# Birdbrain

Open source web investigation & capture tool. Electron desktop app with a companion Chrome extension for capturing and analyzing web content.

## Commands

`package.json` lists every script. The ones below carry a rule the script name does not show.

- `pnpm test <path>` - Single test file, with no `--` (`pnpm test -- <path>` does not filter and runs the full suite)
- `pnpm typecheck` - Typechecks all six tsconfig projects, tests included; see "Testing" below
- `pnpm lint:boundaries` - Packages under `src/packages/` are importable only through their root files, and no import cycles
- `pnpm lint:agents-md` - Advisory, never fails. `CLAUDE.md` and `AGENTS.md` are normally the same document: edit `CLAUDE.md`, then copy it over `AGENTS.md` (no symlink: `core.symlinks=false` checkouts turn it into a one-line file)
- `pnpm preflight` - The full verify block: refuses a dirty tree and a non-24.x Node, runs lint, typecheck, unit tests, build, coverage thresholds and diff coverage, and writes `.preflight/verification.md`
- `pnpm check` - The loop between edits: runs on a dirty tree, picks lint, typecheck, related tests, boundaries and Vale from what changed since `origin/main`, and runs them in parallel. It skips build and coverage, so its summary in `.preflight/check.md` is not a Verification block; `--dry-run` prints the plan
- `pnpm test:reliability` - Reverts the branch's source changes and mutates its changed lines, rerunning the related unit tests each time, to find tests that would not fail if the change were wrong. It edits tracked files while it runs, so it refuses a dirty tree; see "Test reliability probe" in [Testing](docs/agents/testing.md)
- `pnpm test:mutation` - Mutation score from StrykerJS for a whole module or a line range, on demand and never a gate. The default scope is `src/packages/`; for another module pass `--mutate '<glob>'` with `--tests <dir or test file>`, or `--mutate '<file>:<from>-<to>'` to see whether the tests pin the lines you changed. It mutates a sandbox copy, so a dirty tree is fine; see "Mutation baseline" in [Testing](docs/agents/testing.md)
- `pnpm stress:shared-case` - Starts several copies of the built app in one Shared Case, makes them act at random and at once, kills some mid-sync, and checks that all end up with the same content. By hand only, after `pnpm build`; see "Shared Case stress test" in [Testing](docs/agents/testing.md)
- `pnpm build:test-sharp` - Linux only: build sharp against the system libvips for the test runner, then run tests with `BIRDBRAIN_TEST_SYSTEM_SHARP=1`. Works around a SIGSEGV in tests that use sharp under Electron; see "sharp under Electron on Linux" in [Testing](docs/agents/testing.md)
- `pnpm db:migration:new <slug>` - Scaffold the next schema migration: appends a fail-closed `if (version < N)` block to `migrations.ts` and bumps `LATEST_SCHEMA_VERSION` in `core.ts` in one run, refusing when the two already disagree
- `pnpm test:e2e` - Runs `pnpm build` first, and runs under `xvfb-run` on Linux when no display is set. On a Linux desktop pass `--virtual`, or the app opens on the desktop and specs can fail. Other arguments pass through to Playwright
- `scripts/setup-worktree.sh` - Readies a fresh worktree or cloud container on a Linux or macOS host: the pinned Node and Vale (through mise, or without root into a per-user cache, `~/.cache/birdbrain/tools` by default, by `scripts/install-tools.sh`), then dependencies. Run it when `node_modules` or `vale` is missing, and give it to a cloud agent environment as its setup command

Docs site commands run from `website/content/` through `pnpm dlx` (see "Documentation site"): `pnpm dlx mint dev`, `pnpm dlx mint broken-links`.

**Run everything on Node 24.** `.nvmrc` and `.mise.toml` pin it, and CI reads `.nvmrc` (`node-version-file`). It is the major Electron 45 bundles, so the toolchain and the unit tests (which run inside Electron with `ELECTRON_RUN_AS_NODE=1`) share one Node; revisit the pin when an Electron bump moves its bundled Node. `engines.node` is only a floor (`>=24.0.0`): Node 26 satisfies it, so preflight's major check is what holds the pin. `.mise.toml` exists because mise ignores `.nvmrc` by default, so shells and agent worktrees would otherwise land on whatever Node is newest. Electron's own postinstall can exit 0 without extracting its binary (extract-zip's promise never settles on some hosts); `scripts/ensure-electron.mjs` backstops that with the platform's archive tool. If Electron is mysteriously missing, check `node --version` first.

**Test shell behaviour under `bash -c`, never in the agent tool shell.** Hooks (`.claude/hooks/*.sh`) and workflow `run:` steps are bash, but the tool named `Bash` is not always bash: on the maintainer's machine it is zsh, where unquoted parameter expansion does not word-split, so an argument-splitting check passes there and proves nothing about CI.

## Architecture

Electron + React 19 + TanStack Router + React Query + Chrome Extension + SQLite.

Before changing app or extension code, read [Architecture](docs/agents/architecture.md)
for process boundaries, path aliases, data access, routing, state, and feature locations.
Before adding or importing a deep-module package, read [Packages](src/packages/README.md).

## Documentation conventions

Use the canonical paths in `docs/README.md` for tracked documentation.

- **Specs / design briefs / spikes** → `docs/specs/YYYY-MM-DD-<slug>-design.md` (or `-spike.md`, `-brief.md`, `-assessment.md`) — **tracked**
- **Long-lived reference** → `website/content/docs/<topic>.mdx` (no date prefix) — **tracked**, and published to the docs site
- **Architecture decisions** → `docs/adr/NNNN-<slug>.md` — **tracked**
- **Superseded** → `docs/archive/` (preserve original filename) — **tracked**

Adding a long-lived reference page, and the Vale setup for prose linting, are described in `docs/README.md`. Check the docs you changed with `.claude/hooks/vale-prose.sh --base origin/main`: it reports Vale errors on the lines the branch changed, and preflight runs it. A whole-file `vale <file>` also reports errors that predate your edit.

**Writing style.** `docs/agents/writing-guide.md` is the adopted writing standard for all repo prose: Diataxis structure for published pages plus a mechanical rulebook (voice, ordering, formatting).

**Working plans.** Keep the shared plan in its [tracking issue](docs/agents/issue-tracker.md#working-plans). Keep scratch drafts and mock bundles outside the worktree. See [Documentation conventions](docs/README.md) when citing a historical plan.

**Docs may ship in the same PR as the code they describe.** The repository does not require specs, ADRs, or reference docs to have their own PR or commit. Bundling a doc with the `src/**` change it documents is normal and preferred — a guide for a feature that has not merged yet is worth less on its own, and the split costs more than it returns.

Use these paths when a skill suggests a different destination for tracked docs. Keep working plans outside the worktree even when a skill suggests a repository path.

## Documentation site

Before editing `website/` or changing docs deployment, read
[Documentation site](docs/agents/website.md). Mintlify serves `website/content/` at
<https://docs.birdbrain.cc>; there is no build step in this repository.

## Testing

Before adding tests, changing test configuration, or diagnosing test failures, read
[Testing](docs/agents/testing.md) for Electron versus jsdom execution and the six
TypeScript projects. Use `pnpm test <path>` for a single file, without `--`.

## Code style

- No semicolons
- Single quotes
- No trailing commas
- 100 char print width
- 2-space indent
- TypeScript strict mode
- React JSX transform (no React import needed)
- ESLint 9 flat config with TypeScript ESLint + Prettier
- Prefer semantic theme tokens over raw color values in components (exceptions: overlays, status/severity colors)

## Agent skills

### Issue tracker

Issues live as GitHub Issues in `thebristolsound/birdbrain`, accessed via the `gh` CLI. External PRs are not a triage surface. See `docs/agents/issue-tracker.md`.

Two `gh` traps that produce wrong numbers rather than errors. **`gh api --jq` rejects `-r`**, and **`gh issue comment` has no `-q`** — in both cases the command fails, and a pipeline that ends in `| tail -1` swallows the failure and reports success. Never derive a count through a pipe whose exit status you have not checked. Separately, **the label-filtered issue search (`issues?labels=…`) reads GitHub's search index and lags a direct label read by seconds**, so never treat it as authoritative for a decision; read `issues/<n>/labels` for that.

**File a defect only when it is user-visible or evidence-affecting, and file at most two per PR** (ADR-0028). Every other finding (process, tooling, CI, docs wording, a comment that overclaims, style) goes in the PR body's Review findings section (ADR-0060) or the review comment and is discarded when the PR merges. When you do file, say in the issue why it was kept out of the change that found it, and report it as filed with the number. The one exception is an override record (ADR-0007), which files an issue for each finding it defers, past those two.

**Do not write that something "is filed" until it is.** File first, then reference the number you actually got back.

### Triage labels

Five canonical triage roles using their default label strings (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

Two further labels gate dispatch (ADR-0028). `queued` is the maintainer's hand-picked dispatch list: the frontier is `ready-for-agent` and `queued` together, never `ready-for-agent` alone. `process` marks work about the agent pipeline itself (dispatch, gates, ADRs, Vale, CI, skills) and is frozen: never queue it, never dispatch it. `.github/workflows/stale-agent-issues.yml` warns on machine-filed issues untouched for 7 days and closes them at the next weekly run. See `.github/scripts/stale/run.sh` for the exempt labels (ADR-0053, ADR-0065).

### Domain docs

Single-context layout: `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Background jobs (project-local carve-out)

Scheduled Dispatch runs every hour with two slots, under the spend cap.
A weekly T3 Code task on the maintainer's machine runs the `curate-friction` skill, which opens at
most one pull request of wording and hook fixes and never merges
([ADR-0062](docs/adr/0062-a-weekly-task-drafts-the-friction-fixes.md)).
The review fleet reads a PR only while it carries `review:fleet`, a label the maintainer adds by
hand to new feature work; agents never add it. A session that opens a PR runs one
`birdbrain-reviewer` pre-pass at its head, and a session the maintainer started runs one
`sol-loop` round as well when the PR changes a blocking-tier file. Whether the fleet is on or off,
`merge-gate` needs a finished review of the head by a model from another provider than the
author's, and no open Codex P0 or P1 thread
([ADR-0067](docs/adr/0067-nothing-merges-without-a-second-family-review.md)). Codex does not read a
draft: mark the PR ready when your own review step starts (Dispatch waits for the pre-pass), and follow "The second-family review" in
[Background jobs](docs/agents/background-jobs.md). The fleet runs four Claude passes and a Codex
review on each push to a labelled non-draft PR, and `merge-gate` requires its `review/fleet`
status while the label is on. Its report is advice: the maintainer reads it, then takes the label
off before a fix push or the merge
([ADR-0057](docs/adr/0057-a-two-family-review-fleet-reads-every-pr-and-gates-the-merge.md)). Its
switch and limits are the `REVIEW_FLEET_*` repository variables. PR review runs when the maintainer
applies `review:requested`, and every hour as one light read-only pass over a PR he opened
while the `PR_REVIEW_SCHEDULE_ENABLED` repository variable is `true` (ADR-0046). A weekly Repo health run measures the codebase
and rewrites one `repo-health` issue; it holds no stored credential, calls no model, and never
fails on a finding
([ADR-0058](docs/adr/0058-a-weekly-report-shows-repository-health-and-never-fails-a-build.md)).
A half-hourly Roadmap status run rewrites one `roadmap-status` issue from the roadmap's tree of
sub-issues, also with no stored credential and no model; `pnpm roadmap` prints the same status,
and `--json` gives it to an agent
([ADR-0066](docs/adr/0066-the-roadmap-is-a-tree-of-sub-issues-and-its-status-is-computed.md)).
A half-hourly Job runs run rewrites one `job-runs` issue with the last ten scheduled runs of every
scheduled workflow, on the same terms
([ADR-0072](docs/adr/0072-scheduled-job-runs-are-published-to-one-issue.md)).
Before adding automation machinery, read
[ADR-0029](docs/adr/0029-measure-before-expanding-agent-automation.md): verify basic spending
limits and obtain explicit maintainer authorization.

Unattended jobs working a `ready-for-agent` issue, and any session that opens or labels an agent
PR, follow [Background jobs](docs/agents/background-jobs.md): the wait-for-confirmation opt-out,
the `agent-authored` / `agent-pr` labels, diff coverage, PR bodies computed at head (ADR-0018),
and the evidence-path review rule (ADR-0064). Interactive sessions are not covered by that
opt-out.

### Interactive sessions: standing approvals (project-local carve-out)

Three global wait-for-input rules are overridden in this repo. The rationale and amendment target
for each is its ADR; a maintainer veto of any auto-taken decision amends that ADR. Do not copy
this section to the global CLAUDE.md or other repos.

- **Recommended-option picks** (ADR-0015): when the decision is in the ADR-0015 class list
  (naming, placement, pattern-following approach, test shape, installed-API usage, mechanical
  sequencing, toolchain-settled style) and the recommendation is groundable in a repo doc, an
  ADR, an existing pattern, or the toolchain, take it without asking and log it under "Decisions
  taken" in the end-of-turn summary. Still ask for: new dependencies, destructive or
  irreversible actions, spend or external publishing, scope expansion, blocking-tier evidence
  paths, conflicts between documented rules, product or UX decisions with no repo precedent,
  and taste-only calls.
- **Plan approval** (ADR-0016): post the plan, then execute in the same turn when it adds no
  dependencies, touches no blocking-tier file, has no schema migration or data deletion, is
  reversible with git alone, stays inside the ADR-0015 classes, and changes at most 10 files.
  Otherwise wait as before and name the tripped criterion.
- **Completion confirmation** (ADR-0017): report complete on a green full verify block at head
  (`pnpm preflight`) with exit codes captured and real output shown; name any check you
  could not run and wait on that specific check, not on general confirmation. Merging stays
  human.
- **Doc-draft preservation** (ADR-0019): any session that creates or edits a file destined for a
  tracked path (`docs/**`, `CLAUDE.md`, `CONTEXT.md`, `website/content/**`, `.vale/**`) commits
  it before the turn ends: on the session's own branch, or on a `drafts/YYYY-MM-DD-<slug>`
  branch cut from `main` when the checked-out branch belongs to another effort. WIP commits are
  preservation, not ratification; pushing still waits to be asked. Worktrees share the object
  store, so a commit that was never pushed survives a purge and an untracked file does not.

### Posting surfaces

Commit messages, PR bodies and issue or PR comments each have one shape, held with its linter
in a skill: `.claude/skills/post-commit-message/`, `post-pr-body/`, `post-comment/`. Write the
text to a file, run the skill's `scripts/check.sh <file>`, then pass the file (`git commit -F`,
`--body-file`, `--input`). The maintainer merges by applying the `merge` label, which enables
auto-merge with the composed message once the `merge-gate` check passes; a PR from another
account that changes a release-credential file also needs the maintainer's approving review or
`approved` label at head (ADR-0048), a PR the review fleet covers needs `review/fleet` success at head (ADR-0057), and every PR needs
the second-family review (ADR-0067). The maintainer's `break-glass` label stands in for both reviews. Scripted
merges, the dispatcher's included, go through `.claude/skills/merge-pr/scripts/merge.sh <n>`
(ADR-0022).

**Work that changes what a user sees ships with screenshots.** Every PR whose change shows on
screen in the app, the extension's pages, or a docs site page attaches before and after images
to its description through GitHub's file attachment; a change with no visual effect, such as a
refactor that renders the same, carries none. "Screenshots for visual changes" in
`.claude/skills/post-pr-body/SKILL.md` gives the capture and upload steps.

### Worktrees

Close a worktree you finished, or sweep stale ones, with the `teardown` skill; never
`git worktree remove --force` or `git branch -D` by hand. Who creates and removes each kind
of tree: [Worktrees](docs/agents/worktrees.md).

### Interaction defaults

- `AskUserQuestion` calls carry at most two questions; split a bigger ask into consecutive
  calls.
- A research or gap-analysis request ends at the report. Plan approval is a separate, later ask;
  do not start implementing because the report was well received.
- When a decision is deferred to the maintainer, restate the actual question in the message that
  defers it. Never reference an earlier question by position or as "your call" without restating
  it.

## Code Review Rules

Codex's GitHub reviewer reads this section; every reviewer applies it.

### Evidence path

- A change to a `blocking` file in the include list of
  `docs/specs/2026-07-31-evidence-affecting-paths-assessment.md` can change what a capture, hash,
  signature, timestamp, manifest chain, export or verification proves. Flag it when neither a
  known-answer test nor a written justification in the PR description covers the changed
  behaviour, or when a package exported by an earlier version would stop verifying. Safe path:
  both covered (ADR-0004, ADR-0064). No label or sign-off is involved.

### Missing input fails

- A check, verifier, reconciliation or runbook step that meets missing input (an unset
  variable, an absent file, an empty manifest or list) reports failure. Flag code where absence
  reads as a pass: two empty hashes comparing equal, an empty chain verifying as valid, a
  skipped item counted as checked, an exit status of 0 after a mismatch. Safe path: absence is
  its own failure, with its own message.

### Description at head

- The PR description describes the diff at its head commit (ADR-0018). Flag a sentence the diff
  does not support: a fix, guard or test said to be present that is absent, or a count that
  does not match. Safe path: correct the sentence, or land the change it describes.

### Workflow trust

- A workflow that runs on `pull_request_target`, `issue_comment` or `workflow_run`, or that names
  the `paid-runs` or `codex-relay` environment, holds credentials while a PR's author controls
  its input. Flag a step that runs code from the PR's tree (installing its dependencies, running
  its scripts or tests, loading its `.claude/` settings) in a job that holds a secret, or that
  interpolates PR text such as a title, body, branch name or comment into a `run:` script. Safe
  path: scripts come from the default branch, the PR's tree is only read, and PR text reaches a
  script through an environment variable.
