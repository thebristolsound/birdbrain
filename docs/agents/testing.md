# Testing

Paths in this document are repository-root relative.

- **Unit tests** (`tests/`) - Vitest running via Electron runtime (`ELECTRON_RUN_AS_NODE=1`). Config in `vitest.config.ts` (node environment, globals enabled). Covers database, services, store, types.
- **E2E tests** (`e2e/`) - Playwright with Electron. Config in `playwright.config.ts` (30s timeout, 1 worker, trace on-first-retry). Requires `pnpm build` first (handled by `pretest:e2e` script). On Linux with neither `DISPLAY` nor `WAYLAND_DISPLAY` set, `pnpm test:e2e` runs under `xvfb-run` (`scripts/test-e2e.mjs`). `pnpm test:e2e --virtual` does so on a Linux desktop too, which keeps the app's windows off it: while #2754 was built, 17 tests failed on a desktop whose window manager resizes windows, and passed on a virtual display. New specs seed through `e2e/fixtures/seed.ts`: `createCase` drives the New Case form, and `serverToken` plus `seedCapture` post a manual capture to the local capture server with the app's own token, read from the profile's `server-token` file. `e2e/companion-pairing.spec.ts` covers the path a paired extension takes. Older specs keep their own copies of these helpers.

**A flaky E2E spec is a finding.** CI retries a failed spec twice, so a spec that fails and then passes leaves the job green. The E2E job's last step, `scripts/e2e-flaky-summary.mjs`, writes the counts to the job summary and a warning annotation for each spec that needed a retry. Fix the spec in the change that saw it, or list it in that PR body's findings, rather than reading the green job as a pass. It becomes an issue only when the flake is user-visible or evidence-affecting, and the PR has not already filed two (ADR-0028).

**Temporary files stay inside the run.** The node project's global setup (`tests/setup/tmpdir.ts`) points `TMPDIR` at one `birdbrain-test-run-*` directory per run and removes it when the run ends, so `tmpdir()` in a test or a process it spawns lands there. Still remove your own directories in `afterEach` or `afterAll`: a file's leftovers otherwise build up for the length of the run.

**`tests/` and `e2e/` are typechecked (#337).** `pnpm typecheck` runs six projects: the three `src`/extension ones, then `tsconfig.test.node.json`, `tsconfig.test.web.json` and `e2e/tsconfig.json`. The two test projects split on **lib flavour, not on the Vitest project split**: the node one mirrors `tsconfig.node.json` (no DOM lib) and covers the tests exercising main/preload/shared/verifier; the web one mirrors `tsconfig.web.json` plus `chrome` typings and covers `tests/components`, `tests/renderer`, `tests/hooks`, `tests/lib`, `tests/extension` and every `.tsx` under `tests/`. Mixing the two libs in one project is not a shortcut — DOM's `BodyInit` rejects a `Buffer`, so a combined project invents a `TS2769` in `src/main/services/timestamp.ts` against code `tsconfig.node.json` already checks clean, and chasing it means editing production code to satisfy a lib it never runs under. That false positive is the load-bearing argument. The `Response.json()` difference (DOM returns `any`, undici returns `unknown`) is the weaker one: the node project does surface ~80 more `TS18046` errors in `tests/main/services/captureServer.test.ts`, but they are then discarded by one `Record<string, any>` helper in that file, so the split does not currently recover them.

The includes are fail-closed by construction: the node project takes everything under `tests/` and excludes the DOM directories, the web project takes every `.tsx` wherever it sits plus those directories, and each spells out `.ts`/`.mts`/`.cts` rather than `.ts` alone. A new test directory or a stray `.mts` therefore lands in a project rather than in the gap between two hand-maintained lists. `e2e/tsconfig.json` lists the same extensions plus `.tsx`. **Two gaps under `tests/` and `e2e/`.** No project sets `allowJs`, so `.js`/`.mjs`/`.cjs`/`.jsx` is compiled by nothing. And `skipLibCheck` is true in all six projects (five inherit `tsconfig.json:8`; `extension/tsconfig.json:8` sets its own), so `.d.ts` bodies sit in the program unchecked — a `tests/**/*.d.ts` shim looks gated and is not.

`eslint.config.js` still sets no `parserOptions.project`, so **linting** remains untyped — that is a separate change and a separate issue if it is wanted. `src/renderer/env.d.ts` is listed explicitly in the web test project: an ambient `.d.ts` that nothing imports is otherwise not in the program, and every `window.birdbrain` access becomes a phantom error.

A type-level assertion in `tests/` is now live, so `expectTypeOf` is available for a known-answer test rather than only a runtime probe. Note that the mutation-option objects under `src/renderer/lib/api/` are plain literals rather than React Query's `UseMutationOptions`, so their `onSuccess`/`onSettled` callbacks are typed with only the parameters they declare — a test that simulates React Query's four-argument call will not compile.

**A single-file run drops console output from passing tests.** Vitest 5 detects an agent session (`isAgent` from `std-env`) and picks its `minimal` reporter, which sets `silent` to `passed-only`, so a `console.log` in a test that passes prints nothing under `pnpm test <path>` while `process.stdout.write` still does. Three review runs lost a probe to this. Pass `--silent=false` to see the output: `pnpm test <path> --silent=false`.

**Coverage runs take turns.** The unit tests have a 15 second timeout, and some tests that run shell scripts or build an export take several seconds alone. Two full runs on one machine compete for the CPUs, and those tests then time out in files the branch never touched: on 2026-11-08 this failed `tests/dispatchChecks.test.ts` and `tests/main/services/derivedFileStates.test.ts`, and both passed alone. `pnpm test:coverage`, which `pnpm preflight` and the reviewer's coverage run call, therefore runs through `scripts/test-suite-lock.mjs`, and so does the whole-suite run that `pnpm check` starts when a change can affect every test file, such as the Vitest configuration or the lockfile. The script holds `birdbrain-test-suite.lock` in the git directory that every worktree of the clone shares, so a second run prints which run it is waiting for, in `pnpm check` too, and starts when that run finishes. It takes over a recorded lock only when the wrapper and its recorded child have exited or their process start times prove that their IDs were reused. Linux start-time comparisons require matching process namespaces and readable start times. Missing namespace information on Linux, foreign namespaces, live IDs without start times, malformed or unreadable owner records, and nonempty ownerless directories keep the lock held regardless of age. The cleanup guard (`<lock>.reap`) never expires; if its process dies during cleanup, later cleanup attempts wait for manual inspection. The wait has no upper limit.

Before removing either directory, stop all waiters and prevent new test runs across every worktree of this clone. Keep those runs stopped until cleanup finishes, and confirm that no holder, child, or cleanup process can resume. The waiting message prints both paths.

Git executable, permission, trust, and other discovery errors stop the command before it starts. Only Git's explicit outside-a-repository result permits an announced run without the lock. The process the script records beside itself is the launcher it started (`cross-env`, or Electron's `cli.js` under `pnpm check`), not the Vitest process. If the wrapper and that launcher both exit while a descendant keeps running, a waiter can take over their lock. This mechanism does not guarantee exclusion of surviving descendants. A separate clone of the repository has its own lock. `pnpm test` with no path and `pnpm test:reliability` do not take the lock, so start those only when no coverage run is going. When an unrelated test still times out, run its file alone with `pnpm test <path>`.

A failed coverage run can leave an earlier `coverage/coverage-final.json` in place, including when lock creation fails before Vitest starts. Use `pnpm coverage:diff` only after `pnpm test:coverage` succeeds on the current tree; the report's presence alone does not establish freshness.

**`tests/components/**/*.test.tsx` run in the jsdom Vitest project**, not the Electron node one; the node project's `tests/**/*.test.ts` include glob does not match `.test.tsx`. A `// @vitest-environment jsdom` directive in a component test is therefore valid and may be kept for clarity — it is not an invalid override of the Electron environment.

## Real-browser suites

The suites under `tests/main/services/launchedBrowser/` and `companionRelay/` that launch the pinned
Chrome for Testing skip unless they run under `xvfb-run`, so `pnpm test` on a desktop opens no browser
window. Run them with `pnpm test:real-browser`. It gives each file an `xvfb-run` of its own,
puts the Egress suite inside the loopback-only network namespace it requires, refuses to start
when the pinned build is not on disk, and fails when a suite skipped any test or ran none. Vitest runs files in
parallel, so two of these files under one `xvfb-run` share one display, where a browser from
one file can sit in front of the other's while it captures. To run one file, pass it:
`pnpm test:real-browser <file>`.

The relay suite, `tests/main/services/companionRelay/relayBrowser.test.ts`, also needs the built
extension (`pnpm build:extension`), `xdotool`, and port 19845, so quit Birdbrain first.
`extensionKnownAnswer.test.ts` under `tests/main/services/launchedBrowser/` needs the built extension
and that port too.

CI runs these suites in two jobs. `relay-browser` runs the relay suite, and `test` fails when that
job did not pass. `launched-browser` runs every suite, the relay suite included. The ruleset does not
require it and no other job waits for it. On a pull request Dispatch opened, a red or running
`launched-browser` still holds the reviewer pre-pass, and so the merge, because
`.github/scripts/dispatch/checks.sh` counts every job of the CI workflow. The job builds the
standalone verifier first (`pnpm build:verifier`), because `captureKnownAnswer.test.ts` skips its
check with that program when the program is absent. It also lifts Ubuntu 24.04's limit on
unprivileged user namespaces, which Chrome's sandbox and the Egress suite's network namespace need.

## sharp under Electron on Linux

On some Linux systems every test file that uses sharp dies with `Worker exited unexpectedly with signal SIGSEGV`: on the maintainer's Arch machine, `thumbnails`, `export`, `exhibitModel`, `backgroundRenderer` and `burnAnnotations` under `tests/main/services/`. The missing coverage then fails the `src/main/services/*.ts` threshold. GitHub's Ubuntu 26.04 runner crashes on the same five files, and `ubuntu-latest` began resolving to it on 2026-10-27, so the workflow jobs that run the unit tests pin `runs-on: ubuntu-24.04`, which does not crash. The app is not affected: the crash needs `ELECTRON_RUN_AS_NODE=1`, which only the test runner uses.

The cause is [electron/electron#46323](https://github.com/electron/electron/issues/46323). The Electron binary links the system GLib and exposes its symbols to the whole process, while sharp's prebuilt libvips bundles its own GLib. A sharp call that releases an image, such as `sharp(buffer).metadata()`, resolves `g_object_unref` to the system copy, which then calls through a null pointer. A core dump shows it as frame 0 at address `0x0`, called from `sharp-linux-x64-<version>.node`.

The workaround builds sharp against the system libvips, so it shares Electron's GLib, and uses that build only in tests:

1. Install a libvips at least as new as sharp's `config.libvips` (8.18.8 for sharp 0.35.6), linked against the system GLib; `pkg-config --modversion vips-cpp` shows the version the build will use. A sharp upgrade can raise that minimum past your distribution's package. When it does, build libvips from its release tarball into a permanent directory of your own, not one under `/tmp`, with `LDFLAGS=-Wl,-rpath,<prefix>/lib` at `meson setup` so its two libraries find each other, and export `PKG_CONFIG_PATH=<prefix>/lib/pkgconfig` wherever you export `BIRDBRAIN_TEST_SYSTEM_SHARP`, so that installs find it too. On Arch, building libvips needs `glib2-devel`.
2. Run `pnpm build:test-sharp`. It copies sharp into `.cache/test-sharp/` (ignored) and builds it there; nothing under `node_modules` changes. Rerun it after a libvips upgrade. The script loads the new addon before it finishes; when a library the addon links is missing, for example one a system upgrade removed from under a libvips built into your home directory, it deletes the addon and names the library. With `BIRDBRAIN_TEST_SYSTEM_SHARP=1` exported, `pnpm install` runs it for you, so a new worktree or a sharp upgrade needs no separate step; if that build fails, the install only warns, and `scripts/setup-worktree.sh` then stops with an error.
3. Run tests with `BIRDBRAIN_TEST_SYSTEM_SHARP=1`, for example `BIRDBRAIN_TEST_SYSTEM_SHARP=1 pnpm test`, or export it in your shell. `tests/setup/system-sharp.ts` then hands sharp the system build in place of the prebuilt addon.

The swap is test-only by design. `src/main/services/thumbnails.ts` is a blocking-tier evidence path: its output is hashed into signed `derivation` entries that record `sharpVersion` and `libvipsVersion`, and a system build reports the same libvips version while encoding with different codec libraries. Keeping the system build out of `node_modules` keeps it out of the dev app and every package. The cost is that thumbnail bytes in local tests may differ from CI; CI stays the authority for them.

Two approaches that look simpler do not work. Preloading the prebuilt `libvips-cpp.so` with `LD_PRELOAD` crashes Electron itself, and loading the addon with `RTLD_DEEPBIND` aborts in `free()` because Electron's allocator and the deep-bound library disagree.

## Shared Case stress test

`pnpm stress:shared-case` looks for Shared Case data that gets lost, comes back, or differs between members when several people work at once. It starts three copies of the built app, each with a throwaway profile, puts them in one Shared Case, and has every copy do something at the same moment for 60 steps: capture a page, write, edit or delete a note, add a tag or a pin, delete a capture, or sync. At one step in ten, on average, it kills one copy during a sync and starts it again. It then syncs until no copy fetches anything, new `merge` entries included, and compares each copy with the list of writes the app accepted.

Run `pnpm build` first. On Linux without a display, prefix the command with `xvfb-run -a`. The default run takes under a minute. Each copy uses about 750 MB of memory.

A copy passes when it holds every accepted write with its latest text and nothing that was deleted, every Capture reads `verified`, every other member's pin carries a valid signature, its own Manifest chain is valid, and the standalone verifier's code exits 0 on an Evidence Package exported from it. The checks do not cover:

- the real network: the copies reach each other through the end-to-end tests' loopback bridge, so the run needs no internet and tells you nothing about relays or address changes;
- the screens: the script calls the same functions the screens call, so it does not see a button that fails or a list that does not refresh;
- removing a tag, and editing or deleting a pin, which the script never does;
- the pins a revoked member adds after its revocation, whose signatures no other copy reads;
- a write that was in progress when the process died, because a kill lands during a sync only;
- different app versions in one Case.

The options that change what a run covers are `--copies`, `--steps`, `--kill <0-1>`, and `--revoke`, which has the Owner revoke one member halfway through and then checks that nothing crosses in either direction. `--seed` repeats most of an earlier run's choices, but not all, because some depend on what a copy had received by then. `--self-test` damages one copy after a clean run and fails unless the checker reports the damage. `--help` prints the rest.

The command exits 0 with no problems, 1 with problems and 2 when the run could not start or finish. A copy that dies by itself, or does not open again after a kill, ends the run and counts as a problem. It prints the path of `report.json`, which holds the options, the seed, every action with its time and every problem. A run with problems also keeps the copies' profiles and prints their folder. Before you call a problem a defect, run the same options again and read the kept profiles.

Nothing starts this command on a schedule or in CI, and it calls no model and files no issue ([ADR-0029](../adr/0029-measure-before-expanding-agent-automation.md)).

## Test reliability probe

Diff coverage shows that a changed line ran under a test. It does not show that any assertion depends on that line. `pnpm test:reliability` checks the second question for the unit tests, and `.github/workflows/test-reliability.yml` runs it on every pull request that changes `src/`, `extension/src/` or `tests/`. The job is advisory: it writes its report to the job summary and as warning annotations on the diff, exits 0 when it has findings, and fails only when the probe cannot run. It is not a required check, and the dispatch CI read (`.github/scripts/dispatch/checks.sh`) lists it as ignored, so a failed or running probe job neither holds the automated review nor sends the pull request to a fix round.

The probe runs two experiments against the merge base with `origin/main` (`--base <ref>` for another):

- **Revert probe.** It restores every changed TypeScript source file under `src/` and `extension/src/` to its merge-base content, except the files the unit runner never loads (listed in `scripts/test-reliability/lib/changes.mjs`), keeps the branch's tests, and reruns the test files the branch added or edited. A test the branch added or edited that still passes did not need the change. For a fix or a feature, that test does not pin the change. For a refactor that should preserve behaviour, it is the expected result.
- **Mutation probe.** For each changed source file it runs `vitest related` once as a baseline, then makes one change at a time on the lines the branch added: it flips a comparison, logical or arithmetic operator, swaps `true` and `false`, drops a `!`, negates an `if` condition, returns `undefined` in place of a value, or deletes a call statement. Each mutant reruns the baseline's test files with `--bail=1`. A mutant that leaves every test green has survived, and the line it changed is one no assertion depends on. A file whose baseline is red is not probed, and a file no unit test imports is listed as such. The report names every mutant the probe selected by `path:line:column`, with the edit and what became of it: survivors in a table, and the rest (caught, not run for time or skipped) in a collapsed list below it. It cuts code longer than 60 characters.

A surviving mutant is not always a gap. An equivalent mutant changes nothing any input can observe, for example `>=` in place of `>` where the two values can never be equal. Read each survivor and name the input that would expose it, or the reason none exists.

The probe samples at most 40 mutants (`--max-mutants`), spread evenly over the changed lines. Both experiments share one time budget, 15 minutes by default (`--budget <seconds>`): each test run is stopped when the budget runs out, and the report counts a mutant it stopped as not run for time. `--no-revert` and `--no-mutate` turn off one experiment, `--json` prints the result as JSON, `--summary <file>` appends the Markdown report to a file, and `--annotations` prints workflow annotations.

When the cap, the budget or a baseline that could not run left mutation sites in a changed `blocking`-tier file (`docs/specs/2026-07-31-evidence-affecting-paths-assessment.md`) untested, the report opens with that file, how many of its sites were probed, and a `pnpm test:mutation` command for the lines of those sites. The same section names each changed `blocking`-tier file in which the probe has nothing to edit, such as `src/main/index.ts`. "Mutation baseline" below says how to read that command's result.

The probe does not run end-to-end specs, because each mutant would need a fresh `pnpm build`. The `test-reliability-reviewer` agent (`.claude/agents/test-reliability-reviewer.md`) reads changed specs and unit tests against their titles, and uses the probe's report as evidence.

Both experiments edit tracked files while the tests run and put them back afterwards. The probe refuses to start on a tree with uncommitted changes, and `SIGINT` or `SIGTERM` stops the running tests and restores the files before it exits. While any file is edited, `.cache/test-reliability/journal.json` lists it. A run killed with no chance to restore leaves the journal, and the next run refuses to start and prints the `git checkout` command that restores the files. Do not edit files or run other tests in the same tree while the probe runs.

## Mutation baseline

The probe above scores the lines one branch changed, with at most 40 mutants from eight kinds of edit. `pnpm test:mutation` asks the wider question for a whole module: of every fault StrykerJS can write into it, how many do the unit tests catch? It runs on demand, is not in CI, and fails on no score. Use it to find a module whose tests are weaker than its coverage figure suggests, or to check a module before a refactor that will lean on its tests.

Stryker copies the tree into `.cache/stryker-tmp/` and mutates the copy, so it runs on a dirty tree and never edits tracked files. `scripts/test-mutation.mjs` starts it inside Electron (`ELECTRON_RUN_AS_NODE=1`), as `pnpm test` starts Vitest: Stryker's workers run on the binary that started it, and the native modules are built for Electron's ABI.

The default scope is `src/packages/`, scored against the tests under `src/packages/`. For anything else pass both flags:

```bash
pnpm test:mutation --mutate src/shared/safeFilename.ts --tests tests/shared
pnpm test:mutation --mutate 'src/shared/noteDoc.ts:40-90' --tests tests/shared/noteDoc.test.ts
```

**On changed lines.** A line range answers for one function what the probe samples across a branch, and Stryker makes edits the probe does not, such as removing a `.slice()` or a `.filter()`. On the commit of #2582 whose reviewers found a rule no test pinned, the probe had run 6 of 428 sites; a run over that rule's 15 lines, against one test file, took 59 seconds and showed that a `.slice()` could go with the tests still green. `Survived` means the tests ran the line and passed with the edit in place, and `NoCoverage` means none of them ran it. Both speak only for the tests you named, so look for another test that covers the line before you call it a gap. Stryker does not make every edit the probe makes: it never empties a `return` or deletes a single call, and it skips code that a range only partly covers. A line with no mutant in the HTML report is still untested, so break it by hand to check it. Do the same for an expression of more than ten lines, because the probe's command covers only one line of it. Expect the time to grow with the lines and the test files: a run over hundreds of lines takes many minutes.

`--mutate` is Stryker's own flag and takes globs and line ranges. `--tests` belongs to the script: the directories or test files, comma-separated, that the mutants are scored against. Within them, a mutant reruns only the test files that import the mutated file. Keep `--tests` narrow. With all of `tests/` in scope, `src/shared/safeFilename.ts` (28 lines) pulled in the IPC and component suites and took seven minutes. A narrow scope also asks the stricter question: whether the module's own tests pin it.

Do not use Stryker's `--testFiles` for this. With it, Stryker 10.1 switches a mutant on only after the test file has loaded, so a mutant in code that runs as a module loads (a top-level constant, or a function a test file calls at its top level) is never live and is reported as a survivor. `vitest.mutation.config.ts` narrows the tests in the Vitest config for that reason.

A test that reads source files as text fails the initial run, because each sandboxed source file carries all of its mutants side by side. `vitest.mutation.config.ts` lists the ones to leave out (`READS_SOURCE_AS_TEXT`); add any other you meet.

The report lands in `.cache/stryker/report/mutation.html`, with every mutant shown in place and the tests that covered it. Each set of arguments keeps its results in its own `.cache/stryker/incremental-<hash>.json`, so a run reports only the mutants in its own scope. The next run with the same arguments retests only mutants whose code or covering tests changed; `--force` retests everything.

Read survivors as you read the probe's: name the input that would expose the mutant, or the reason none exists. Two kinds are usually noise here. A mutated log or error-message string is only a gap when the wording is part of a contract, and a `>=` for `>` survives wherever the two values can never be equal.

## Shared Case session

`pnpm session:shared-case` gives two agents a copy of the app each, so that they can work one Shared Case through the app's own screens, as two colleagues would. Use it to find what a script cannot see: a control that misleads, a change that arrives and never shows, or an edit that disappears without a message. It is exploratory, so two runs differ, and it proves nothing by passing.

The first trial, on 2026-12-29, took 16 minutes, 1,031 commands and about 520,000 tokens. It found [#2771](https://github.com/thebristolsound/birdbrain/issues/2771), [#2772](https://github.com/thebristolsound/birdbrain/issues/2772) and [#2773](https://github.com/thebristolsound/birdbrain/issues/2773).

1. Run `pnpm build`, then `pnpm session:shared-case start` in a terminal of its own. On Linux it needs Xvfb, and a container that runs as root also needs `ELECTRON_DISABLE_SANDBOX=1`. It opens both copies with throwaway profiles, serves five made-up websites on this machine, and prints their addresses and the folder that holds the run.
2. Start two agents, one as Rowan and one as Imani. Give each the [charter](../../e2e/charters/shared-case-two-people.md), the website addresses, and `<folder>/rowan` or `<folder>/imani` for the diary. Do not give either the answer to the case.
3. When both have reported, and not before, run `pnpm session:shared-case check`. It verifies every capture in both copies, which records a result that the agents would otherwise see change on screen. It prints:
   - every capture, note, tag, address or comment that differs between the copies;
   - every capture that does not read `verified`;
   - any Manifest chain that is not valid;
   - the answer to the case, to compare with their conclusion.
     It does not compare drawings, note links or saved searches, and work that was never saved looks the same in both copies. It waits up to 90 seconds for a sync to settle. It exits 0 when the copies agree, 1 when they differ or one could not be read, and 2 when no session answers.
4. Run `pnpm session:shared-case stop`, or press Ctrl+C. The folder keeps the pictures, the diaries, the chat, each agent's commands and both profiles. Delete it when you have read them.
5. Repeat every finding by hand, and file only what the maintainer approves.

Each agent has 300 commands, and `start --limit <n>` changes that. The desk warns an agent that is running out and then refuses, because in the trial both agents went past the limit that their brief gave them. The limit does not count tokens, so watch those too.

The copies reach each other through the end-to-end tests' loopback bridge and need no internet, so a session tells you nothing about the real network. On macOS and Windows the two copies share the desktop and its clipboard, and nobody has tried a session there.

Nothing starts a session on a schedule or in CI, and the command itself calls no model ([ADR-0029](../adr/0029-measure-before-expanding-agent-automation.md)).
