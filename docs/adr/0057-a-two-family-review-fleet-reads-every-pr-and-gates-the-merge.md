# A two-family review fleet reads every PR and gates the merge

**Status:** Accepted

**Date:** 2026-11-10

**Amended 2026-11-27 by [ADR-0060](0060-agents-fix-only-must-fix-review-findings-and-list-the-rest.md):**
the passes read a PR description's Review findings rows as a record of review history they do not
check, so none of it goes in `not_checked`; only a row's fixing commit, its filed issue and the
section's counts are checked.

**Amended 2026-12-01:** decision 3 asks for each ruling in an inline comment. It asked for closing
lines, and Codex publishes its inline comments and a fixed summary, so those lines did not arrive
([measurement and test](https://github.com/thebristolsound/birdbrain/pull/2326#issuecomment-7329810044)).

**Amended 2026-12-02:** the maintainer approved the pipeline improvement plan after council
judgment. Decision 4 gains explicit recovery of an interrupted verification: a maintainer-only
manual run may request it when the recorded Actions run attempt conclusively ended cancelled
or timed out. The request cannot restart a running check, recover a successful or failed
completed review, or exceed three verification starts at the head. New starts retain their run
ID and attempt. Old records without that identity cannot recover. Sweeps and comment events
never request recovery. This does not enable same-head finder re-reviews or reset their state.

**Verification journal amendment, 2026-12-02:** new heads create a separate machine-authored
version 1 attempt journal before their finder claim. Each verification appends its run ID,
run attempt, finding digest, generation identity and start time, then reads the authenticated
journal back before handing off paid work. The three-start ceiling belongs to the head.
Replacing a report cannot reset it. Missing or inconsistent journals and legacy heads with no
journal cannot start another verification; use a substantive commit or Matt's recorded override.
Late results from an earlier run cannot update a journal-backed report. Journal records stay
out of automatically attached source conversations; an explicit source reference still reads
them. This amendment does not enable or schedule the fleet.

**Finder allocation amendment, 2026-12-02:** deleting a state comment no longer grants a fresh
finder allocation. The planner reads the complete authenticated commit-status history. An
existing state or prior review evidence blocks a new finder claim at that head. Only complete
known no-model statuses, such as waiting for the daily cap, do not count as paid-review evidence.
An unreadable history stops planning. This also holds a stacked head whose old scope no longer
covers the proposed merge. It needs a substantive commit or Matt's recorded override until
generation-bound same-head review and its separate attempt ledger are implemented and proven.
An agent never invents a commit or deletes records to obtain another allocation.

The current merge gate binds fleet success to the commit, not to a description or linked-source
snapshot. A linked issue or contract-comment edit starts neither merge workflow. An already
armed auto-merge can therefore retain its old green verdict while another check finishes.
Continuous source freshness is not established. The planned live armed-merge test and a
generation-identifying repeat Codex review remain activation prerequisites. No new trigger or
automatic disarming mechanism is added by this amendment; that needs the follow-up decision
recorded in the approved plan.

**Amended 2026-12-02:** the fleet reads a PR only on request, and on a cheaper model. In a
Claude Code session on 2026-12-02 the maintainer judged a fleet run on every PR more review than
the repository needs, after a measurement of the week starting 2026-11-26 found the fleet's
Claude passes used about half of the Claude usage the maintainer's plan carried, roughly as much
as every interactive session on the maintainer's machine. Decision 1 now covers a PR only while
it carries the `review:fleet` label, and `merge-gate` requires `review/fleet` only on such a PR
(decision 5); removing the label drops the requirement. `REVIEW_FLEET_MODEL` is
`claude-sonnet-5-5` in place of decision 2's `claude-opus-5-5`. `REVIEW_FLEET_ENABLED` stays the
off switch of decision 6. The other `merge-gate` rules stand.

**Amended 2026-12-06:** the fleet is off, and one reviewer reads each PR in its place. The
maintainer set `REVIEW_FLEET_ENABLED` to `false` on 2026-12-02. In a T3 Code session on
2026-12-06 the maintainer said the fleet costs too much, asked for a lighter review, and accepted
this one. A session that opens a PR runs one `birdbrain-reviewer` pre-pass at its head before it
hands the PR over. In a session the maintainer started, a PR that changes a blocking-tier file
(`docs/specs/2026-07-31-evidence-affecting-paths-assessment.md`) also gets one round of the
maintainer's own `sol-loop` skill, which is kept outside this repository, so a second model
family still reads a change to the evidence path. A session without that skill says in its
hand-over that the round did not run. A PR that Dispatch opens gets the pre-pass only, as
before. This adds no status that `merge-gate` reads: with the
variable `false` the gate requires no `review/fleet` (decision 6), and its other rules stand.
Decisions 1 to 5 describe the fleet as it runs when the variable is `true`.

**Amended 2026-12-22:** [ADR-0067](0067-nothing-merges-without-a-second-family-review.md) makes a
second provider's review of the head commit a `merge-gate` requirement on every pull request, with
the fleet on or off. The maintainer's `break-glass` label stands in for that review too.

**Amended 2026-12-28:** the fleet comes back as advice on new feature work. The maintainer chose
this on a decision card in the planning project on 2026-12-28, over keeping the label on until the
merge and over leaving the fleet off. The maintainer adds `review:fleet` by hand to a finished
feature pull request, reads the report, and takes the label off before a fix push or the merge.
No code changes: with the label off, `merge-gate` stops requiring `review/fleet`, the `merge` label
works again, and a push starts no review. The reasons are the two costs the fleet had when it read
every pull request. It reviewed each push, and of its 297 reviews from 2026-11-14 to 2026-12-02,
91 failed only because a check did not finish. Defect fixes get no fleet review. This replaces the
2026-12-06 amendment's rule that the fleet is off. The one-reviewer pre-pass and the `sol-loop`
round for a blocking-tier file stand as that amendment set them. `REVIEW_FLEET_ENABLED` stays the
switch: while it is `false`, the label starts no review. The label is not for a pull request that
Dispatch owns, because a red report starts a fix push there whether or not the label is still on.

**Implementation checkpoint, 2026-12-02:** generation handling is behind
`REVIEW_FLEET_GENERATIONS=true`, which remains inactive. Each finder claim gets a distinct
machine-authored report carrying repository, pull request, head, effective merge base,
description and source digests, a UUID and its Actions identity. The status targets that
comment. Paid input preparation and result recording check the same identity; the merge
entry point authenticates the current carrier and re-reads contracts before accepting it.
Routine history edits require valid counts and existing fixing commits. Attachment replacement
requires a trusted upload for that head and retains screen names in the identity. Unknown
shapes change identity. Source identity omits pagination metadata, outsider comments and known
operational records; explicit links still load those records.

The manual `rereview_finder` input additionally requires `REVIEW_FLEET_SAME_HEAD_READY=true`
and the maintainer's dispatch. It retains the head journal and old finder claims, enforces the
daily cap and rejects duplicate requests. Codex must echo the unique generation in each
finding and ruling; ambiguous responses stay undecided. Neither variable is enabled here.
The live fleet stays off. The repeat-Codex prerequisite has no runtime result, and the current
merge triggers still cannot close the armed-auto-merge race described above. These mechanisms
must not activate by setting variables around those prerequisites.

**Manual merge amendment, 2026-12-03:** Matt selected a fresh manual merge for fleet PRs
to close the pending-check path that retained an old green contract snapshot. While a PR
carries `review:fleet`, the merge-label job disables auto-merge and refuses the request.
Applying that label, or enabling auto-merge on a labelled PR, also requests disarming. The
merge gate refuses an armed or unreadable auto-merge state even while the fleet is disabled.

The maintainer uses `.claude/skills/merge-pr/scripts/merge.sh` through `gh`. The script checks
the authenticated maintainer, disables any existing auto-merge before checking required
statuses, and reads live contracts through the gate immediately before its merge request.
It binds the request to the checked head, rechecks the PR body and base, and uses the immediate
REST merge endpoint. A refusal queues nothing. The dispatcher cannot take this path. A stored
green status alone grants no automatic fleet merge. External contract edits and the final
merge remain separate GitHub operations; this policy establishes a fresh manual check, not
an atomic lock on linked issues. Direct use of GitHub's merge controls bypasses this local
procedure and remains the maintainer's responsibility.

This amendment replaces the armed-auto-merge activation prerequisite with the manual policy
and its acceptance tests. Generation-bound same-head review still requires the repeat-Codex
canary. The fleet remains disabled. Neither prerequisite authorizes enabling it globally.

**Runtime checks, 2026-12-03:** the maintainer authorized exactly two Codex requests on
[a disposable draft](https://github.com/thebristolsound/birdbrain/pull/2359). Codex produced
[the first ruling](https://github.com/thebristolsound/birdbrain/pull/2359#discussion_r4780336618)
and [a fresh second ruling](https://github.com/thebristolsound/birdbrain/pull/2359#discussion_r4780359171)
at the same full head, with distinct generation IDs and review IDs. The production readers
accepted each response for its own generation and rejected the old response for the second.
The first response put its generation tag inside the ruling sentence. The parser now accepts
one exact tag either inline or on its own line; missing, multiple, and mismatched tags still
leave the response undecided. The first request used the configured work account, the second
the verified maintainer connection; Codex completed both. The draft closes without merging.

A local execution of the old and new merge-label steps against simulated GitHub state also
reproduced the armed race. After a contract edit and the last pending check completed, the old
step left auto-merge armed and the simulated PR merged. The new step disarmed it, refused the
request, and left the PR open, with no model work. This checks the workflow path locally;
it does not claim a live GitHub race experiment. The manual-policy code must reach the default
branch before generation recovery can activate. The fleet and both generation flags remain
inactive here.

Amends [ADR-0046](0046-scheduled-review-of-maintainer-prs.md), whose hourly schedule this
replaces, and [ADR-0041](0041-merges-are-requested-by-label.md), whose merge rule gains a
requirement. Supersedes
[ADR-0056](0056-cross-model-review-is-advisory-and-runs-on-the-maintainers-machine.md). New
automation under [ADR-0029](0029-measure-before-expanding-agent-automation.md): the maintainer
authorized it on 2026-11-09, chose its shape, and set its spend limit (decision 6).

## Context

On 2026-11-09 the scheduled PR review had been holding at its cap of 4 reviews a day for hours,
and the maintainer asked for every PR to get adversarial reviews from two model families that
check each other's work, as the carson-agents repository does, without running anything on his
machine. The review benchmark behind ADR-0056 had already shown the two families catch
different defects: of 19 blocking defects that shipped, Claude Opus 5.5 caught 6 and
`gpt-6.1-sol` 8, only 3 of them the same.

Three facts shaped the design:

- **The GPT side cannot run in Actions on the ChatGPT plan.** OpenAI's guide to ChatGPT sign-in
  in CI says not to use it for public repositories, and it needs a persistent self-hosted runner.
  An API key bills per token outside the plan.
- **Codex's GitHub reviewer already runs on the plan, in OpenAI's cloud.** It reviews this
  repository's PRs, follows the "Code Review Rules" in `AGENTS.md`, and answers `@codex review`.
  It takes no structured input and sets no status a gate can read.
- **Codex answers only an account connected to Codex.** A spike on 2026-11-10 posted
  `@codex review` from the machine account on #2145. Codex replied within seconds with "To use
  Codex here, create a Codex account and connect to github", and reviewed nothing.

## Decision

`.github/workflows/review-fleet.yml` and `.github/scripts/review-fleet/fleet.mjs`.

1. **Scope.** Every open, non-draft PR the maintainer or the machine account opens from this
   repository, on open, ready-for-review and every push. A fork's head never runs next to the
   paid credentials, and Dependabot's events carry none.
2. **Claude finds.** Four passes run in parallel at `claude-opus-5-5` and `high` effort, each
   returning JSON checked against a schema: correctness, claims against code, contract and
   repository rules, and tests that cannot fail. Each runs in the PR's checkout with only user
   settings loaded, so a PR's own `.claude/` settings and hooks never load next to the
   credential, and may read, grep and glob files, nothing else. It gets no shell, because even
   `git diff --no-index` can print the job's credentials; the diff, the commit history and the
   sources come in as files, which decision 5 lists.
3. **Codex finds, and checks Claude.** A relay comment asks `@codex review` at the head and
   lists Claude's blocking findings, asking for one inline comment each whose text starts with
   `F<n>: CONFIRMED` or `F<n>: REFUTED`, at P2 when it refutes. Codex's inline findings at the head, with their P0 to P3 badges, are its findings.
4. **Claude checks Codex.** When Codex answers, a fifth Claude pass rules on each Codex finding:
   confirmed, refuted or unclear. A pass that rules twice on one finding keeps the ruling
   that blocks: confirmed over unclear over refuted, in any order. The plan job writes the
   pass's start time and attempt count into the state comment before the pass runs. A pass
   that records no result within 180 minutes fails the status and is not started again, and
   the check starts at most 3 times at one head.
5. **The script decides.** `review/fleet` is `failure` on a blocking finding the other family
   confirmed (Claude's `BLOCKING`, Codex's P0 and P1), and, because missing input fails, on a
   pass that did not finish its assigned source review or listed unfinished source work, a relay
   never posted, Codex not answering within the timeout, a relayed finding Codex did not rule on, a Codex finding the
   Claude check left unruled, or a P0 or P1 Codex finding the Claude check ruled unclear: an
   undecided finding was not checked, so it is never counted as refuted. Rulings count only
   from Codex text tied to the head. It is `success` otherwise. `merge-gate` requires it at
   head on every PR the fleet covers, and the fleet re-runs red `merge-gate` runs when the
   status turns green. The maintainer's `break-glass` label stands in for it, in the fleet and
   in `merge-gate`, and for nothing else: the fleet's override status says so, and `merge-gate`
   accepts it only while the label stands and its last labeller is the maintainer.
   Every reader also requires the dedicated `merge/break-glass` success stamp from the workflow
   token queried at the exact head, with that full head in its description. The label event
   stamps its event head, never a later head.
   `merge-on-label.yml` removes the label on every push and fails on removal errors; even a
   failed removal cannot authorize a later commit. Evidence approval is a separate stamp.
   On 2026-11-10 the maintainer narrowed completeness to assigned source review. Each pass
   reads the complete diff, PR title/body/commits, trusted rules, all closed issues and
   referenced review contracts, plus the repository documents those rules require for the
   changed areas. Correctness traces changed behavior through callers, guards, error paths
   and races; claims checks each changed assertion against source; contract checks the diff
   against its source contracts and applicable rules; tests checks changed assertions against
   the behavior they claim and identifies changed behavior without a meaningful regression.
   Unrelated unchanged modules are outside the assignment. Missing source inputs, unfinished
   traces and malformed required output still fail. A referenced review contract is every
   `https://github.com/` issue or pull request link, and every `comment <number>` pointer of
   eight or more digits, in the description and in each source fetched from it. A pointer does
   not say which kind of comment it names, so the pass reads it as an issue comment first and
   as an inline review comment only when that read is a 404. It fails when neither read
   answers, and any other error on the first read fails without the second. A link names a
   comment by its fragment, percent-decoded, whatever path or query comes before it:
   `#issuecomment-<id>`, `#pullrequestreview-<id>`, `#discussion_r<id>`, or the `#r<id>` that
   the Files changed view writes for an inline review comment. A fragment in none of those
   forms is malformed when it does not decode, or when, with letter case, hyphens and
   underscores ignored, it contains `comment` or `review`, or starts with `discussion_r` or `r`
   and then has a digit or ends; any other fragment reads as the issue or pull request. A link
   to another repository, a link with a malformed fragment, or a link to an issue, comment or
   review with an empty body, is a missing source input: the pass fails before the paid call.

   On 2026-11-11, in the PR sweep's coordinating session, the maintainer asked for the passes
   to be handed the facts they had been listing as unchecked, with the policy unchanged: git
   history, the stack a pull request sits on, rulings posted as issue comments, sources a
   description names by number, and who wrote each source and when. The trusted step writes
   them before the paid call (`history.mjs`, `inputs.mjs`):

   - `commits.json` lists every commit from the merge base with `main` to the head, parents
     first: its parents, author date, subject, the files it changed against its first parent,
     the pull request it belongs to, whether the base branch has it, and, for a merge of two
     parents, whether its tree is the one `git merge-tree --write-tree` produces for them. One
     patch per commit, against its first parent, comes with it, cut at 256 KiB with the cut
     recorded.
   - `stack.json` names the base branch and lists the pull requests of this repository below
     the head, bottom first: an open one whose head the head contains, an open one on the
     chain of base branches, since a parent that has moved on is no longer an ancestor, and,
     among the 100 most recently updated closed ones, one whose head the head contains, since
     a parent merged by squash leaves its commits behind. A commit belongs to the lowest of
     them whose head contains it, and to this pull request when none does.
   - `diff-base.patch`, written when the base branch is not `main`, is the diff from the merge
     base with that branch to the head. It is the pull request's own change and the assigned
     review scope, and it also shows a commit the head merged from `main` that the base branch
     lacks. The diff against `main` stays as context, because the pull requests below are
     reviewed on their own.
   - `base-tree/` holds every file at the merge base with `main`: the repository as it stood
     before the change. When the base branch is not `main` and its merge base with the head is
     another commit, `base-branch-tree/` holds every file at that commit. The step writes each
     file from its stored blob, so no checkout, filter or hook runs; it makes no symbolic link
     and no submodule, lists each one it left out, and fails on a path that would leave the
     directory or name a repository inside it, and on a path the tree names twice. The passes
     check a "before this change" or "on main" citation there.
   - Every diff, the one against `main` included, and the merge check take their attributes
     from an empty tree, so a `.gitattributes` in the pull request can neither mark a file as
     binary, which would empty its hunks, nor name a merge driver.
   - Each source carries its author and creation time. Each issue and pull request among the
     sources carries the conversation comments the maintainer or the machine account wrote on
     it, without the fleet's own state and relay comments. No other author's comment is added
     this way, and a pull request's reviews and inline review comments are not listed. A
     comment or review the description links is still read as its own source, whoever wrote
     it.
   - A bare `#<n>` in the description is read as this repository's issue or pull request
     `<n>`, unless it sits in a code span, a fenced block or an HTML comment, or is the target
     of a Markdown link. Line endings saved as CRLF are read as line feeds. What that source
     cites is not followed.

   A review that read only `diff-base.patch` counts only for what it read. Each pass's output
   says which base branch it ran against and which commit its scope starts from, and the saved
   state keeps both; a pass that says neither, or another scope than the first pass, fails.
   While the base is not `main`, the fleet's success begins `stacked change only:` and
   `merge-gate` does not count it. Once the base is `main`, the fleet reads from the API the
   trees of the head, of `main`, of their merge base and of the commit the scope starts from.
   The review covers the merge when, for every file the head changed that differs from `main`,
   `main` holds the file exactly as it was where the scope starts; the status then becomes a
   plain success. Otherwise, and when a tree cannot be read, the head is owed a review of the
   whole diff. A state saved before scopes were recorded has none, and read the whole diff
   against `main`.

   The limits are 60 sources, 200 such comments, 1 MiB of `sources.json`, 300 commits and
   512 MiB for one tree. Going over one fails the pass before the paid call with the limit in
   the message; no source, comment, commit or file is dropped to fit. An unset `MAINTAINER` or
   `MACHINE` fails the same way. An unfinished source check still fails, and nothing moved from
   `not_checked` to `runtime_limitations`: a claim these files do not settle, such as what an
   old release tag contains, is still unchecked.

   New schema version 2 outputs attest source completion with `source_review_complete`, keep
   unfinished source checks in `not_checked`, and record prohibited or unperformed runtime and
   external checks separately in `runtime_limitations`. The saved state and public report
   retain those limitations as unverified, including the Claude check of Codex. The report must
   render and save before success is published; size or storage errors fail and surface their
   error instead of dropping limitations. Runtime limits
   do not satisfy source questions or turn an unclear ruling into a refutation. Required CI
   gates remain unchanged; fleet success certifies completed source review only. Aggregation
   validates required fields again and rejects old outputs. Old saved records and mixed
   unchecked lists are not converted, filtered or cleared to make them pass. A fresh review
   under the trusted implementation and new contract is required.

6. **Spend.** Claude runs on the existing `CLAUDE_CODE_OAUTH_TOKEN` and Codex on the
   maintainer's ChatGPT plan; nothing bills per token. The maintainer asked for no hard cap for
   now, controllable without a PR. The limits are repository variables: `REVIEW_FLEET_ENABLED`
   (`false` stops every job before a paid step, and `merge-gate` then stops requiring the
   status), `REVIEW_FLEET_DAILY_CAP` (heads reviewed in 24 hours, default 40, counted from the
   fleet's own state comments), and `REVIEW_FLEET_CODEX_TIMEOUT_MINUTES` (default 45).
7. **The relay token.** The relay is posted with a fine-grained token for the maintainer's
   account, `CODEX_RELAY_TOKEN`, the only credential Codex answers. It lives in its own
   environment, `codex-relay`, deployable from `main` only. The one job that reads it checks
   out `main`, runs no model and no PR code, and posts one comment the script composed and
   passed through the credential redactor.
8. **The hourly PR review stops.** `pr-review.yml` keeps its `review:requested` label path and
   loses its schedule. The local `cross-model-review` job of ADR-0056 is removed.
   [ADR-0046](0046-scheduled-review-of-maintainer-prs.md), amended 2026-12-10, brings an hourly
   schedule back at a light depth, behind a repository variable.

9. **The spend guard names more actors here.** The #1310 ruling admits a secret-reading job only
   when the maintainer starts its attempt, or on a schedule's first attempt. The fleet starts on
   events other accounts cause, so on 2026-11-10 the maintainer amended the ruling for
   `review-fleet.yml` only: each of its secret-reading jobs names, as its own condition, the
   maintainer, the machine account, Codex's app (`chatgpt-codex-connector[bot]`) and the
   workflow token that the sweep's manual runs come from (`github-actions[bot]`). The sweep
   keeps the schedule's first-attempt rule. A re-run by anyone else runs nothing paid.
   `tests/spendGuardWorkflows.test.ts` holds the named list, and holds the relay token to the
   relay job and its `codex-relay` environment.

## Consequences

- The relay token can do more than post comments. A fine-grained token that comments on PRs can
  also label them, and `merge`, `approved` and `break-glass` are all the maintainer's labels, so
  a leaked token defeats the ADR-0041 gate. The maintainer chose this over an OpenAI API key and
  over dropping the GPT check of Claude. Scope the token to this repository, give it the
  shortest expiry the maintainer will renew, and revoke it at any sign of misuse.
- Relay comments appear under the maintainer's name. They carry a `review-fleet:relay` marker,
  and dispatch leaves them, and the fleet's own state comments, out of the activity that wakes
  a cycle.
- A merge now waits on Codex. When Codex is slow or down, PRs stay red until it answers, the
  timeout fails the status, or the maintainer applies `break-glass`.
- Codex's reply format cannot be enforced. An answer that rules on nothing fails closed, so
  false reds are expected until the relay's wording settles.
- A finder claim requires a head with no prior review evidence. Deleting comments cannot reset
  that allocation. A relay before a historical claim cannot rule on its reused finding IDs.
  Description-only finder recovery remains unavailable under the amendment above.
- One push costs four Claude passes, a Codex review, and one more Claude pass when Codex finds
  anything. At the October rate of about 2.4 qualifying PRs a day plus agent PRs and their fix
  rounds, the default cap of 40 heads a day is not the limit on a normal day.
- Each pass reads more from the API than the sources alone: the open pull requests, one page
  of closed ones, and the comments of each issue or pull request among the sources that
  reports any.
- Retire the fleet, move the GPT check to an API key, or restore a hard cap by amending this
  record.
