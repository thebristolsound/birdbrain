# Save at quit (#650), follow-up 3 of #2702

Run on 2026-12-27. All seven items are built and pushed to
`fix/650-654-relaunch-window-and-refused-launches`. The new head is
`710b7ec682a07bb145fb42d74dbe653fc7703513`, on top of `e895885fb`.

On a Linux build of the new code, a quit right after typing saved the text and exited in all 8 runs.
With a save made to fail, both dialog buttons did what the ruling asks. The Windows, macOS and
update-install paths were not run live. They are listed in the last section.

## Design

`src/main/saveBeforeQuit.ts` is a new module that stands in front of `before-quit`.

1. The first `before-quit` is cancelled, and the main window's page is asked to save its notes.
2. The page answers whether every note is stored. When it is, the module calls `app.quit()` again,
   and that second `before-quit` runs the quit steps.
3. When the save fails, a dialog asks. "Stay" forgets the request, so nothing has to be undone:
   no quit step has run and `quitBeganAt` was never set.

These choices need a reason:

- **The page is asked at every quit, not only when it last reported unsaved text.** The report can
  be a moment behind the typing. The cost is one cancelled `before-quit` and a round trip of about
  2 ms. A page that has not reported yet, such as the loading screen, is not asked.
- **The limit is 3 seconds.** That is below the 5 seconds that Windows and systemd-logind give an
  app at the end of a session. It counts in ticks of 100 ms, so time in which the main process is
  itself blocked counts as one tick. Without that, a save that took 4 seconds on a locked database
  would have raised the dialog although the text was stored.
- **A page that does not answer raises the dialog only if it last reported unsaved text.** Otherwise
  the app quits, and the window is destroyed first.
- **After the decision no window can stay open.** `will-prevent-unload` is overridden for every
  page, and a window still open 2 seconds later is destroyed.
- **An update install is held back as a whole.** electron-updater starts the installer first and
  quits afterwards, so a "Stay" at that quit would come too late.
- **Two editors register their save:** the note workspace, and the note field in a Capture's
  details panel. The second one lost up to 1.5 seconds of typing at a quit, with no refusal.

## Items and commits

| Item | What was built | Commits |
|---|---|---|
| 1. Save first, then quit with no prompt | The save step and the page's side of it | `4e7a4a33`, `d7411296`, `6e4e0dba` |
| 2. Dialog with two buttons, "Stay" by default and for Escape | `askAboutUnsavedNote` in `src/main/index.ts` | `6e4e0dba` |
| 3. "Stay" cancels the quit completely | The gate is the first statement of `before-quit` | `4e7a4a33`, `6e4e0dba` |
| 4. "Quit and lose the change" exits | The change is logged as lost, then the quit goes on | `4e7a4a33`, `6e4e0dba` |
| 5. No window open over a closed database | The unload override and the 2-second backstop | `6e4e0dba` |
| 6. The 10-second rule does not count the save step | `quitBeganAt` is set only after the decision | `6e4e0dba` |
| 7. Every way a quit starts | Menu, Ctrl+Q and window close: `6e4e0dba`. Signals and session end: `d4e321dd`. Update install: `4290b887` | as listed |

`710b7ec6` adds one test and corrects one, after an edit to the code showed that no test held those
cases.

### A save that fails when nobody can answer

For SIGTERM, SIGINT, SIGHUP, a Linux or macOS shutdown, and the Windows `session-end` event, no
dialog opens. The app exits with code 0, the change is lost, and the log gets the warning
`app.quit_note_lost`. A signal that arrives while the dialog is open takes the dialog away and does
the same. A second identical signal ends the process at once, as it does today.

On Windows the save starts at `query-session-end`, before the session is certain to end, because
Windows may end the process soon after `session-end`.

## What a user sees

- **Dialog title:** `Birdbrain`
- **Message:** `This note has changes that could not be saved`
- **Detail:** `If you quit now, the last change to the note is lost. If you stay, Birdbrain keeps
  running and the note keeps your text, so you can try again or copy it.`
- **Buttons:** `Quit and lose the change` and `Stay`

**One difference to rule on:** on macOS, closing only the window does not quit the app. There the
first button reads `Close and lose the change`, and the detail speaks of closing the window. The request
named only the quit wording.

To see the dialog, open a note and run this against the profile's `birdbrain.db` while the app runs.
Then type and quit:

```sql
CREATE TRIGGER stop_notes BEFORE UPDATE ON notes
BEGIN SELECT RAISE(ABORT, 'disk full'); END;
```

`DROP TRIGGER stop_notes;` lets saves work again.

## Live runs

The runs used Linux x64, Electron 45.8.2, Node 24 and a non-root user, each with its own `Xvfb`,
profile and capture server port. Unlike the earlier report, `openbox` ran as the window manager, so
that the dialog could take the keyboard. "Debugger" means Playwright. "None" means that a preload file
in the main process typed with `sendInputEvent`, with no debugger attached. The script types 19
characters and quits at once.

### The four cases

| Case | Debugger | None | What was seen on the new head |
|---|---|---|---|
| 1. Type, then quit at once | 4 of 4 | 4 of 4 | The process exited with code 0 after 56 to 177 ms. The typed text was in the database. |
| 2. Type, wait 3 s, quit | 1 of 1 | 1 of 1 | The process exited with code 0 after 50 to 65 ms. The typed text was in the database. |
| 3 and 4. Launch 3 s after the quit | 1 of 1 | 1 of 1 | The old copy was gone. The launch opened a working copy whose note held the typed text. |
| 3 and 4. Launch 12 s after the quit | 1 of 1 | 1 of 1 | The launch handed over to the copy from the 3 s launch and exited with code 0. |

The 15 s launch of case 3 was not repeated separately. No stuck copy exists any more, so it would
repeat the 12 s row. At `e895885fb`, case 1 still left the app running over a closed database, once
with and once without a debugger.

### A save made to fail

The failure is the trigger above, unless the row says otherwise.

| Case | Debugger | None | What was seen |
|---|---|---|---|
| "Quit and lose the change" | 1 of 1 | 1 of 1 | The dialog came after 72 to 96 ms. The process exited with code 0, and the database held only the old text. |
| "Stay" with Escape | 1 of 1 | 1 of 1 | See the next table. |
| "Stay" with Enter on the default button | Not run | 1 of 1 | The same as Escape. |
| Launch 11.5 s after the quit, dialog open | Not run | 1 of 1 | The launch exited with code 0. The old copy stayed, its dialog was still up, and reads worked. |
| Database locked by another process, each button | Not run | 1 of 1 each | The dialog came after 5.1 s, because SQLite waits 5 s and blocks the main process. |
| Database locked for 4.2 s, then released | Not run | 1 of 1 | No dialog opened. The text was stored, and the process exited after 4.3 s. |
| Page hangs, then "Quit and lose the change" | Not run | 1 of 1 | The dialog came after 3.1 s. The window closed before the quit steps ran. |
| SIGTERM while the dialog is open | Not run | 1 of 1 | The dialog went away, and the process exited with code 0. |

In every run that chose "Stay":

| What was checked | Result |
|---|---|
| `notes.list` from the window | It worked. |
| Capture server, `GET /api/status` | It answered 200. |
| `session.lock` and `cleanExit` | The lock was present and `cleanExit` was false. |
| Logger | A line sent from the page reached the log file. |
| A launch more than 10 s after the quit | It exited with code 0, and the old window was shown again. Nothing restarted. |
| Saving after the failure was removed | The typed text was stored. |
| A later quit | The process exited with code 0, with the text stored and `cleanExit` true. |

### Every way a quit starts

These ran with no debugger, once per cell unless a count is given.

| Way | `e895885fb` | New head |
|---|---|---|
| Menu item Quit | Stuck over a closed database | Text stored, exit 0 |
| Ctrl+Q, as a real key press | Stuck over a closed database | Text stored, exit 0 |
| Closing the window (Alt+F4) | Refused silently, and the app kept running | Text stored, exit 0, in 5 of 5 runs, one of them with a debugger |
| Closing the window, save fails, "Stay" | Not run | The window and the services stayed |
| Closing the window, save fails, lose | Not run | Exit 0 |
| SIGTERM | Stuck over a closed database | Text stored, exit 0 |
| SIGTERM, save fails | Not run | Exit 0 with no dialog, the change lost and logged |
| SIGINT | Not run | Text stored, exit 0 |
| Quit with nothing typed | Not run | Exit 0, no dialog |

**One run that did not count:** in an earlier batch, one Alt+F4 run raised no `close` event at all,
and the app kept running. The key press probably never reached the window, but that was not
confirmed. All 9 later Alt+F4 runs with unsaved text and a working save closed the app.

## Tests

None of the new test files loads at `e895885fb`, because the modules they import do not exist
there. To show what each test holds, 46 single edits were made to the finished code and the tests
rerun. Every edit made at least one test fail. Two tests were written or corrected on the way, and
the edits they answer were rerun.

### `tests/main/saveBeforeQuit.test.ts`

The file fails at `e895885fb`, because the module is missing.

| Test | An edit that makes it fail |
|---|---|
| tears nothing down until the note is saved, then exits with no dialog | The quit does not ask the page. |
| asks the page even when it last reported nothing unsaved | The quit asks only after a report of unsaved text. |
| goes on at once while no page has reported | A window whose page has not reported is asked. |
| closes the window even when text was typed after the answer | `mayUnload` returns false. |
| exits without the change when the save fails and the Operator gives it up | A failed save opens no dialog. |
| leaves everything as it was after Stay, and a later quit works | "Stay" is treated as lose, or the request stays open. |
| asks the Operator when the page does not answer in time | The time limit is removed. |
| reads an answer that was held up while this process was blocked | The limit is one timeout. |
| quits a page that hangs with nothing unsaved, with no dialog | A silent page always counts as a loss. |
| starts one save for a quit asked for twice | The check for a running request is removed. |
| stops waiting for a page that has crashed | A crash does not end the wait. |
| does not wait for the page of a reloaded window until it reports | A reload keeps the old report. |
| focuses the window however long the dialog is open, and after Stay | "Stay" is treated as lose. |
| counts the 10 seconds from the end of the save step | The quit does not ask the page. |
| saves first, then closes and quits | The close is not asked. |
| quits when the change is given up, and keeps the window after Stay | A close that is given up does not quit. |
| closes only the window on macOS, and says so | The dialog always says quit. |
| becomes a quit when one is asked for meanwhile | A quit does not take over a close. |
| saves and exits | The quit does not ask the page. |
| exits without the change, and with no dialog, when the save fails or has no answer (2 tests) | The unattended flag is not set. |
| takes away a dialog that is open | The dialog is not aborted. |
| saves without quitting when the session only may end | `saveNow` does nothing. |
| starts the installer only once the note is saved | The install is not held back. |
| does not start it after Stay | The install is not held back. |
| asks once when the change is given up | The accepted loss is not remembered. |
| asks again at the next quit when the installer did not start | The accepted loss is never cleared. |
| runs no quit step before the save step has decided | `markCleanExit` or `quitBeganAt` moves above the gate, or the backstop is removed. |
| asks before the main window closes, and unloads a page that the quit has released | Either handler is removed. |
| offers to lose the change or stay, with Stay as the default and for Escape | The default button changes. |
| takes a signal and the end of the session as quits nobody can answer | SIGTERM is left to Electron. |
| saves before an update installs | The install handler is not wrapped. |

The last five read the source text of `src/main/index.ts`, as the tests already on this branch do.
They show that the lines are there, not that Electron acts on them. The live runs cover that, except
for the session events, the update install and the 2-second backstop.

### Other test files

| File and test | At `e895885fb` | An edit that makes it fail |
|---|---|---|
| `noteSaves.test.ts`: tells main that the page is there | Fails, module missing | The first report is removed. |
| `noteSaves.test.ts`: reports a change of the whole page only | Fails, module missing | Every change is reported. |
| `noteSaves.test.ts`: saves every open note and answers once all are stored | Fails, module missing | The page never answers. |
| `noteSaves.test.ts`: answers that a note is not saved (2 tests) | Fails, module missing | One failed save is hidden, or a rejection is not caught. |
| `useNoteAutosave.test.tsx`: writes the text at once, without the debounce | Fails, module missing | The workspace note is not registered. |
| `useNoteAutosave.test.tsx`: says the text is not stored when the write fails | Fails, module missing | The workspace note is not registered. |
| `useInlineNoteEditor.test.tsx`: writes the text at once | Fails, module missing | The Capture note's save does nothing. |
| `useInlineNoteEditor.test.tsx`: creates one note for text that is typed on | Fails, module missing | The new note's id is ignored, so it is created twice. |
| `useInlineNoteEditor.test.tsx`: writes text typed before the quit while its note was being created | Fails, module missing | The save does not wait for the create. |
| `useInlineNoteEditor.test.tsx`: says the text is not stored when the write fails | Fails, module missing | The Capture note's save does nothing. |
| `systemHandlers.test.ts`: passes on what the page says about its notes | Fails | The handler drops the answer. |

Three existing tests changed. `focusOrCreateWindow.test.ts` and `webviewBlockedRequests.test.ts` find
`before-quit` by its text, which now has a parameter. `tests/preload/bridge.test.ts` lists the new
event, and it passes at `e895885fb` as well.

## Written justification for `src/main/index.ts`

**Which lines moved:** none of the existing quit steps moved. `before-quit` still runs
`markCleanExit`, `quitBeganAt`, the launched browser, the blocked-request lines, the logger, the
extension check, the updater, extraction, sharing, the capture server and the database in that
order. Two things were added inside it. The first statement now returns early while the notes are
being saved, and a timer after `quitBeganAt` destroys any window left open 2 seconds later.

Outside `before-quit`, these were added: the `close`, session-end and crash handlers of the main
window, the unload override, the signal and shutdown handlers, the dialog, and a wrapper around the
update install.

**Why no evidence result changes:** none of these lines writes a Capture, computes a hash or a
signature, requests a timestamp, or builds a manifest, an export or a verification. The one write
that a quit can now cause is a note save through the existing `notes:update` and `notes:create`
calls. That is the write the editor's own timer makes 0.7 or 1.5 seconds after typing.

**What does change in time:** a quit reaches the same steps later, by the length of the save step.
The capture server and sync keep running until then, so a Capture that arrives while the dialog is
open is stored as at any other moment.

No other changed file is on the list at blocking tier. Four are advisory: `src/main/ipcHandlers.ts`,
`src/main/ipc/systemHandlers.ts`, `src/shared/ipc.ts` and `src/shared/types.ts`.

## Checks

| Command | Exit code | Result |
|---|---|---|
| `pnpm build` | 0 | Run at `710b7ec6`. |
| `pnpm lint` | 0 | 0 errors and 39 warnings. Run at `4290b887`. |
| `pnpm typecheck` | 0 | Run at `4290b887`. |
| `pnpm lint:boundaries` | 0 | Run at `4290b887`. |
| `.claude/hooks/vale-prose.sh --base origin/main` | 0 | This push changes no document. |
| Related tests, 35 files | 0 | 732 passed. Run at `4290b887`. |
| The two test files of `710b7ec6` | 0 | 56 passed. ESLint and the web test project's typecheck also exited 0. |
| `pnpm test`, the whole suite once | 1 | 17,823 passed, 2 failed, 148 skipped. Run before the commits were made. |
| `notes`, `app-lifecycle` and `capture-detail-panel` end-to-end specs | 0 | 8 passed at `710b7ec6`. |

The two failures of the whole suite were these:

- `launchedBrowser/knownAnswer.test.ts` fails in this container, as the method comment says.
- `webviewBlockedRequests.test.ts` looked for the old text of `before-quit`. It was corrected in
  `6e4e0dba` and passes in the related run. The whole suite was not run again after that.

`710b7ec6` changes only two test files, so the checks at `4290b887` cover the same source.

## Images

Branch `shots/2702-3` holds the pair. The before image is `main` at the merge base `4da46d248`,
15 seconds after the quit: the window is still open, with "Could not save" in its status line. The after image is
the new code with the dialog. The native dialog could be captured. Its frame and light colours are
those of the virtual display's `openbox` and GTK theme, not of a desktop.

The two images are of different situations, as asked. In the before image the quit itself broke the
save. In the after image the trigger did, because the save otherwise succeeds and there is nothing
to show.

## Not done or not demonstrated

- **Windows and macOS:** nothing was run there. That covers `query-session-end`, `session-end`, the
  macOS shutdown event and closing only the window on macOS. On macOS a logout may be reported as
  interrupted, because the first `before-quit` is cancelled.
- **Linux shutdown through logind:** this was not run.
- **Restart for an update:** only unit tests cover it, because a development build cannot install.
- **The 2-second backstop:** no live run needed it. Only its presence is tested.
- **SIGHUP:** it was not sent in a live run.
- **After "Stay":** sync was switched off in these runs, and no browser was launched. The updater
  does nothing in a development build. For these three the evidence is that no quit step had run.
- **A Capture's note field at quit:** this has unit tests, but no live quit was made while typing
  there.
- **Drafts that need a click to save:** the Add note dialog and a pin's comment box are not saved at
  a quit, because Cancel discards their text. This reads "a note with unsaved text" as a note that
  saves by itself.
- **The evidence-path list:** `src/main/saveBeforeQuit.ts` is not on the exclusion list of
  `docs/specs/2026-07-31-evidence-affecting-paths-assessment.md`. This branch did add
  `focusOrCreateWindow.ts` there. The request limits document changes, so the row is left to the
  planner.
- **User:** builds, tests and live runs ran as the non-root user `shots`. The commits and pushes were
  made by root, whose session holds the signing key and the GitHub access.

Two other defects were noticed and not changed:

- When a Capture's bound note no longer exists, its field treats the empty answer to a save as a
  success.
- Leaving a Capture within 1.5 seconds of typing cancels the pending save when no blur came first.
