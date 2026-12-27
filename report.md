# Review findings on the save step (#650), follow-up 4 of #2702

Run on 2026-12-27. All eleven items are built and pushed to
`fix/650-654-relaunch-window-and-refused-launches`. The new head is
`c0b0b1d80c466e42bcd2d75437e858500ae47352`, on top of `710b7ec68`, with a plain push.

The blocking defect is fixed: a Capture's note field now answers that its text is not stored when the
update stored nothing, and the dialog opened for that case in a live run. The red `test` check passes
in CI at the new head. The update install, Windows, and macOS were not run live. They are listed in the
last section.

## Items and commits

| Item | Commit | What changed |
|---|---|---|
| 1. An update that stored nothing | `f96f5e0e` | `useInlineNoteEditor.ts` remembers the text of an update that `onUpdate` answered with nothing. The quit callback answers false while the field still holds that text. |
| 2. The quit of an installer | `ec00e5f4` | That quit saves again. When the save fails it opens no dialog, logs the loss and exits. When the page did not answer before the install, its window is destroyed once the installer has started. |
| 3. The dialog after a page crash | `344f1c20` | The dialog is told that the page is gone, and leaves out its "If you stay" sentence. |
| 4. The log label | `6ce1dfcd` | The label is `Birdbrain went on without a note change it could not save`, and the comment in `src/shared/types.ts` matches it. |
| 5. The link of a restarted copy on macOS | `05ec3250` | Startup reads the link from its arguments on every platform. |
| 6. The evidence path list | `9bc3ead5` | One row for `src/main/saveBeforeQuit.ts`, below the row for `src/main/focusOrCreateWindow.ts`. |
| 7. The red check | `999c8b81` | One test calls both channels with a source and without one. |
| 8. The wiring | `f35fb389` | `e2e/quit-saves-notes.spec.ts`, with a case for the note workspace and one for a Capture's note field. |
| 9. The source-text tests | `316d5359` | `block()` fails when either end is missing, in both files, and the lines the request names are pinned. |
| 10. The module | `d0a1093d` | The cases the request names. |
| 11. The Capture note field | `c0b0b1d8` | The guard against sending the same text again, and the two reports about text typed during a write. |

### Notes on the code

- **Item 1, what the flush does outside a quit:** it sends, stores, and returns the same as before. Only
  the unsaved report to main changed: it still says "unsaved" after a refused update, so a page that then
  hangs or crashes still raises the dialog. The answer also holds when the 1.5 second timer or a blur
  made the refused update before the quit, and after Escape, which brings back the refused text.
- **Item 1, a limit:** the refusal ends when the field is bound to another note, or to none after the
  note list was read again without the deleted note. The field drops the text at that moment. That
  is the behaviour from before this branch.
- **Item 2, the log:** when the Operator gives a change up before the install and the second save fails
  too, `app.quit_note_lost` is written twice. The first line belongs to an install that may not have
  started, and the second to the quit.
- **Item 2, a page that hangs:** the window is destroyed after the installer has started, because
  closing the last window quits the app. The installer's quit then finds no page and does not wait
  another 3 seconds. If the installer did not start, Birdbrain still quits on Windows and Linux.
- **Item 3, the wording:** only the sentence was removed, so the dialog of a crashed page still offers
  the "Stay" button. The change is lost with either button by then.
- **Item 3, a limit:** a page that crashes while the dialog is already open does not change its text.

### Item 5: can a link arrive twice on macOS?

By reading, it should not. macOS gives the link to the stuck copy as `open-url`, and that copy passes
it on in the arguments of the fresh copy. No second `open-url` for the same click is expected in the
fresh copy.

If both did arrive, there would still be no double navigation in the usual order. Until the page asks
for its link, `focusOrCreateWindow.ts` holds one target, the last one, and gives it out once. If the
second one came after the page had asked, the page would open the same target again. Nothing removes
that duplicate.

One order is open, on every platform: a different link that is opened while the app is starting gives
way to the one in the arguments, because startup reads the arguments last. Windows and Linux
already behaved this way.

The comment at `src/main/focusOrCreateWindow.ts:46-47` is now true on every platform, so it stays. The
comment on `findDeepLinkInArgv` in `src/main/services/deepLink.ts` names the restarted copy.

## Live runs

The runs used a Linux x64 build of `c0b0b1d8`, Electron 45.8.2, Node 24 and the non-root user `shots`,
with `Xvfb` and `openbox`. Each run had its own profile. A script loaded into the main process typed with
`sendInputEvent` and called `app.quit()` once the text was in the editor. "Debugger" means that
Playwright launched the app. Real key presses from `xdotool` answered the dialogs.

### The cases the request names

| Case | Debugger | Runs | From quit to exit | Exit code | Text in the database |
|---|---|---|---|---|---|
| Note workspace, quit right after typing | No | 2 of 2 | 30 and 27 ms | 0 | The typed text |
| Note workspace, quit right after typing | Yes | 2 of 2 | 24 and 27 ms | 0 | The typed text |
| Capture's note field, quit right after typing | No | 1 of 1 | 27 ms | 0 | The typed text |
| Capture's note field, quit right after typing | Yes | 1 of 1 | 31 ms | 0 | The typed text |
| Save fails, the "Quit and lose the change" button | No | 1 of 1 | The dialog came after 20 ms | 0 | The old text, and one `app.quit_note_lost` line |
| Save fails, the "Stay" button with Enter | No | 1 of 1 | The dialog came after 19 ms | See below | See below |

The save was made to fail with a trigger on the `notes` table that raises a "disk full" error. With the app still
running, `notes.list` worked, the capture server answered 200, the window was visible and the editor held the
typed text. The trigger was then removed. The next quit stored the text and exited with code 0 after
20 ms.

These results are from one complete batch. Three of the cases had also run once before it, to try the
script, with the same results. Two earlier starts of the script ended before they typed anything,
because the script did not reload the page after it created the Case. They do not count.

### Two cases added

| Case | What was seen |
|---|---|
| Capture's note field, the note is another member's | The dialog opened after 4 ms. After "Quit and lose the change" the process exited with code 0, the database held the old text and the loss was logged. |
| The page's process is killed during the save | The dialog opened with only "If you quit now, the last change to the note is lost." After "Quit and lose the change" the process exited with code 0. |

For the other member's note, the script wrote a foreign `author_installation_id` into the row. No second
installation took part.

**One way of crashing the page did not work here:** `webContents.forcefullyCrashRenderer()` blocked
the main process in this container. It did so with no quit in progress as well, so that run says
nothing about the save step. The page's process was ended with SIGKILL instead.

## Tests

Each edit below was made alone to the finished code in a copy of the tree, and the test file was run
again. "Seen" means that the test named was seen to fail. All 40 unit edits and all 3 end-to-end
edits were caught.

### `tests/main/saveBeforeQuit.test.ts`, the module

| Test | The edit in `src/main/saveBeforeQuit.ts` that makes it fail | Seen |
|---|---|---|
| asks the Operator when the page does not answer in time (changed) | A page that hangs is marked as gone. | Yes |
| gives the page less time than a session that ends gives the app | `SAVE_ANSWER_MS` is 5000. | Yes |
| stops waiting for a page that has crashed, and says that the page is gone (changed) | `rendererReplaced` does not mark the page as gone. | Yes |
| takes a dialog that could not open as Stay, and a later quit works | The `catch` is removed, or it gives the change up. | Yes |
| lets the page refuse to unload until the quit is decided, and after Stay | `mayUnload` returns true always, or while a request is open. | Yes |
| asks once when the window is closed again meanwhile | `closeRequested` begins without looking for an open request. | Yes |
| quits the app on macOS when only its window was closing | `quitUnattended` does not turn the request into a quit. | Yes |
| saves again at the quit of the installer once the change was given up (changed) | `quitRequested` does not ask while an install starts its quit. | Yes |
| opens no dialog when the save fails at the quit of the installer | The check for a started installer is removed from `decide`. | Yes |
| closes the window of a page that hangs before anything is torn down | `win.destroy()` is removed from the install path. | Yes |
| does not start over a quit that is still being decided | `beforeInstall` does not look for an open request. | Yes |
| gives way to a signal, which quits without the installer | `quitUnattended` does not turn the request into a quit. | Yes |
| asks again at the next quit when the installer did not start (changed) | `installing` is never cleared. | Yes |

### The source-text tests

The first seven rows are in `tests/main/saveBeforeQuit.test.ts`, and the last two are in
`tests/main/focusOrCreateWindow.test.ts`.

| Test | The edit in `src/main/index.ts` that makes it fail | Seen |
|---|---|---|
| destroys every window that a quit leaves open for 2 seconds | The `destroy()` line is removed, or the delay is 20000. | Yes, each |
| asks the page to save, and hears its reports, its answers and its end | `noteSaves: saveBeforeQuit`, either `rendererReplaced` call or the save request is removed, or `closingQuits` is always true. | Yes, each |
| asks before the main window closes, and unloads a page that the quit has released (changed) | The `will-prevent-unload` handler moves below the `getType()` return. | Yes |
| offers to lose the change or stay, with Stay as the default and for Escape (changed) | `signal` is removed, or the message changes. | Yes, each |
| says that the note keeps the text only while its page is there | The detail always has both sentences. | Yes |
| takes a signal and the end of the session as quits nobody can answer (changed) | The `powerMonitor.on('shutdown'` line is deleted. `block()` now fails there too, because that line is its closing text. | Yes |
| `block()` in this file (changed) | The same edit. | Yes |
| reads a deep link from its own arguments at startup on every platform | The check for `darwin` comes back. | Yes |
| `block()` in this file (changed), through "notes the quit before anything before-quit waits for" | The closing text of the `before-quit` handler is spaced differently, so that it is not found. | Yes |

### Other test files

| File and test | The edit that makes it fail | Seen |
|---|---|---|
| `focusOrCreateWindow.test.ts`: leaves the new deep link where the fresh copy looks for it at startup | `restartArguments` leaves out the link. | Yes |
| `ipcHandlers.test.ts`: passes on what the page says to the source it was registered with, and drops it without one | The source is ignored, or the default functions are removed. | Yes, each |
| `useInlineNoteEditor.test.tsx`: says the text is not stored when the update stored nothing | The quit callback answers true. | Yes |
| `useInlineNoteEditor.test.tsx`: still says so when the refused update came before the quit, and after Esc | The quit callback answers true, or any one of the three reports after a refused update says that the text is saved. | Yes, each |
| `useInlineNoteEditor.test.tsx`: says the text is stored once a later update stored it | A stored update does not clear the refusal. | Yes |
| `useInlineNoteEditor.test.tsx`: does not hold the refusal against the note of the next Capture | Binding another note does not clear the refusal. | Yes |
| `useInlineNoteEditor.test.tsx`: sends text once when the stored copy reads differently from it | The guard `currentDoc() !== written` is removed. | Yes |
| `useInlineNoteEditor.test.tsx`: reports text typed while an update is written as unsaved | The report after an update ignores later edits. | Yes |
| `useInlineNoteEditor.test.tsx`: reports text typed while its note is created as unsaved | The report after a create says that the text is saved. | Yes |

### `e2e/quit-saves-notes.spec.ts`

Each edit was built and run, and both cases failed each time.

| The edit | How both cases failed |
|---|---|
| `followNoteSaveRequests()` is removed from `src/renderer/main.tsx`. | The next launch did not have the typed text. |
| `noteSaves: saveBeforeQuit` is removed from `src/main/index.ts`. | The next launch did not have the typed text. |
| The `requestSave` in `src/main/index.ts` sends nothing. | The app was still running after 2.5 seconds. |

The first version of the spec allowed 10 seconds for the exit and did not catch the third edit: the
editor's own timer saved the text during the 3 seconds that main waited. The limit is therefore 2.5
seconds. A runner so slow that a normal quit takes longer would fail the spec.

## Written justification for `src/main/index.ts`

This restates the justification for the whole branch at `c0b0b1d8`.

**Which lines moved:** none of the existing quit steps moved. `before-quit` still runs
`markCleanExit`, `quitBeganAt`, the launched browser, the blocked-request lines, the logger, the
extension check, the updater, extraction, sharing, the capture server, and the database in that order.
The branch adds two things for the save step inside it: the first statement returns early while the
notes are being saved, and a timer after `quitBeganAt` destroys any window left open 2 seconds later.

Outside `before-quit`, the save step adds the `close`, session-end and crash handlers of the main window,
the unload override, the signal and shutdown handlers, the dialog, and a wrapper around the update
install. This push changes two of those places: the dialog leaves out one sentence when the page is
gone, and startup reads a deep link from its arguments on macOS too.

**Why no evidence result changes:** none of these lines writes a Capture, computes a content hash,
requests a timestamp, or builds a manifest, an export, or a verification. The viewer policy, the guest
preferences and the request filter are unchanged. A deep link only chooses which screen opens.

**What a quit can write:** a note, through the existing `notes:update` and `notes:create` calls. Such a
save signs the note's row, through the same `signLocalRow` call that the editor's own timer reaches
0.7 or 1.5 seconds after typing. The signature covers the same fields in the same way. Only the moment
is earlier.

**What does change in time:** a quit reaches the same steps later, by the length of the save step. The
capture server and sync keep running until then, so a Capture that arrives while the dialog is open is
stored as at any other moment.

No known-answer test covers these lines, and no known answer moved. No other changed file is on the list
at blocking tier.

## Checks

All of these ran as `shots` at `c0b0b1d8`, unless the row says otherwise.

| Command | Exit code | Result |
|---|---|---|
| The four changed test files | 0 | 329 passed. Run on the same content before the commits, except for one assertion rewritten for lint. |
| `pnpm test:coverage`, the whole suite | 1 | 17,847 passed, 1 failed, 148 skipped. |
| `pnpm test:coverage` on `tests/main/ipcHandlers.test.ts`, for that source file only | 0 | 220 passed. `src/main/ipcHandlers.ts` has 100% of functions, lines and statements, and 83.33% of branches. |
| `pnpm lint` | 0 | 0 errors and 39 warnings. |
| `pnpm typecheck` | 0 | All six projects. |
| `pnpm lint:boundaries` | 0 | No violation. |
| `pnpm build` | 0 | |
| `.claude/hooks/vale-prose.sh --base origin/main` | 0 | 2 Markdown files checked. |
| `quit-saves-notes`, `notes`, `app-lifecycle` and `capture-detail-panel` end-to-end specs | 0 | 10 passed. |
| CI at `c0b0b1d8` | - | `test`, `e2e`, `lint`, `typecheck` and `build` passed. |

The one failure of the whole suite is in `launchedBrowser/knownAnswer.test.ts`, which the method
comment names as a failure of the container. Vitest prints no coverage when a test fails, so the
threshold was confirmed with the second run. That run used one test file, and the rest of the suite can
only add to it. The `test` job, which checks the thresholds of the whole suite, passed in CI.

`tests/main/saveBeforeQuit.test.ts` also passed at `344f1c20` and `ec00e5f4`. The other commits between
the old head and the new one were not tested one by one.

## Not done or not demonstrated

- **The update install:** only unit tests cover item 2, because a development build cannot install. The
  order of electron-updater's quit was read in its source.
- **Windows and macOS:** nothing was run there. For item 5 that covers whether `app.relaunch` hands its
  arguments on, and whether macOS sends a second `open-url`.
- **`powerMonitor`, the 2-second backstop and `closingQuits`:** the tests read the source text. They show
  that the lines are there, not that Electron acts on them.
- **A deleted note at quit:** the unit test covers the empty answer. The live run used another member's
  note.
- **`pnpm preflight` and `pnpm coverage:diff`:** neither was run here.
- **The pull request:** its description, its threads and its labels were not touched. The description
  still needs to describe this head.
- **User:** builds, tests and live runs ran as `shots`. Root made the edits, commits, and pushes,
  because its session holds the signing key and the GitHub access.
- **Images:** none was made for this report. The usual text of the dialog for a quit is unchanged, but after a
  page crash it is shorter.
