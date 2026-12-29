---
name: override-record
description: Compose and post the ADR-0007 override record for an agent PR merged over a `request changes` pre-pass. Files an issue per deferred finding so nothing is lost, and asks the human only for the dispositions that need judgement. Use when a PR carries the record debt the dispatch routine reports, or before merging over a verdict.
---

# Override record — the button

ADR-0007 requires a record when a human merges an agent PR whose final pre-pass said
`request changes`. Writing one by hand is the friction this skill removes. Repo:
`thebristolsound/birdbrain`.

**What is automated: everything except judgement.** Finding the verdict, enumerating the
findings, filing an issue per deferred finding, composing the record, posting it, verifying it
conforms. **What is not: whether a finding is deferred or disputed**, because that is the
maintainer's statement about their own merge and the ADR says so.

The default is **defer**. That is the honest default — it concedes the finding is real and
keeps it alive as a filed issue — and it is the one that needs no prose. Disputing is the
exception and the only thing that costs typing.

## Usage

`/override-record <pr-number>` — or with no argument, find the debt automatically.

## 1. Find the debt

With a PR number, work that one. Without, sweep for every merged `agent-pr` PR lacking a
conforming record, not just the most recent one — the routine's hygiene check only ever looks
at the latest closed PR, so older debt is invisible to it and accumulates silently:

```shell
R=thebristolsound/birdbrain
gh api --paginate "repos/$R/issues?state=closed&labels=agent-pr&per_page=100" \
  --jq '.[] | select(.pull_request) | .number'
```

For each, read when it merged, the pre-pass result at its head, and whether a record exists.
The comment queries print one line per match, oldest first, across every page:

```shell
# Merge time, or `not-merged`, then the head.
gh api "repos/$R/pulls/<n>" --jq '[.merged_at // "not-merged", .head.sha] | join(" ")'
# Pre-pass statuses on that head, newest first. The two accounts are the ones that post a verdict;
# the seeding workflow's `Not an agent PR` success is not one.
gh api --paginate "repos/$R/commits/<head>/statuses?per_page=100" \
  --jq '.[] | select(.context == "agent/pre-pass")
    | select(.creator.login | IN("thebristolsound", "birdbrain-agent"))
    | [.created_at, .state, .description] | join(" ")'
# Verdicts, by heading.
gh api --paginate "repos/$R/issues/<n>/comments?per_page=100" \
  --jq '.[] | .created_at as $t | (.body|sub("^(>[^\n]*\n)+\\s*"; "")|split("\n")[0:8])
    | select(.[0]|test("^(\\*\\*|#{1,3} )`?((Second )?pre-pass|Review verdict|Reviewer (pre|re)-pass|agent/pre-pass)"; "i"))
    | [$t, .[0], (.[1:]|map(select(test("Verdict:"; "i")))|.[0] // "")] | join(" ") | .[0:260]'
# Override records. No output means there is none.
gh api --paginate "repos/$R/issues/<n>/comments?per_page=100" \
  --jq '.[] | .created_at as $t | (.body|sub("^(>[^\n]*\n)+\\s*"; "")|split("\n")[0])
    | select(test("Override record")) | [$t, .] | join(" ")'
```

Check that each command exited 0 before reading its output as an absence. On a merged PR, ignore
every status and verdict later than the merge time, because the merge did not override it. Keep a
later record: late is still a record. Then take the first row that matches:

| What is left | Result |
| --- | --- |
| The newest status is `success` | No debt. An approval can carry forward as a status with no new comment (ADR-0021). |
| No status, and the last verdict approves | No debt. |
| The last verdict is `request changes`, and a record posted after it accounts for every `blocking` and `gate` finding in it as deferred, disputed or fixed | No debt. It needs no second. |
| The last verdict is `request changes`, and one or more records posted after it still leave a finding out | Debt, for the findings left out. |
| The newest status is `failure`, and the last verdict is `request changes` on that head | Debt, for every finding. |
| Anything else | Unclear. Read the comments by hand, and report the PR as unclear when they do not settle it. |

Read the record and the verdict in full for the third and fourth rows: the marker alone proves
nothing, because a comment that only asks for a record carries it too. Three states land in the
last row by design:

- A `failure` with no verdict on that head is a review that did not finish.
- No status with a last verdict of `request changes` can hide a later approval, because GitHub
  returns no statuses for some older heads.
- When every verdict came after the merge, the merge overrode none of them.

Continue for a PR with debt, and for an unmerged PR the maintainer is about to merge over a
`failure`. Report anything else and stop.

## 2. Enumerate the findings

Read the **final** pre-pass in full — not an earlier round's, and not a summary of it. Every
finding in it is outstanding by definition: the pre-pass that requested changes is the one
being overridden, and no fix round followed it or the verdict would have been re-run.

Take every `blocking` and `gate` finding, less any that step 1 found covered by an earlier record.
`advisory` findings are optional; include them if they are cheap to file, and say which you skipped
rather than silently dropping them.

For each finding capture: its number and one-line summary, the `file:line` it cites, and its
severity band.

## 3. Classify against ADR-0007 rule 3 — before anything is filed

**Findings against the evidence gate itself may not be deferred.** That is the known-answer
test or its written justification, and backward verification of existing packages (ADR-0064). Deferring one
would merge an admitted gap in exactly the obligations ADR-0004 and ADR-0005 exist to enforce.

If any finding is of that kind, **stop before filing anything** and put it to the human: it
must be fixed in a follow-up PR or disputed on the merits, and the record cannot be posted
until they say which. Never auto-defer one, and never quietly reclassify it as an ordinary
finding to make the flow proceed.

## 4. Ask the human once, for the whole set

Present the findings as a numbered list with the proposed disposition — **deferred** for every
one, except any rule-3 finding, which has no proposal. Ask a single question: which of these
should be disputed instead, and why.

Do not ask per finding. Do not ask whether to proceed. One question, one answer, then act.

If the answer names none, everything defers.

## 5. File one issue per deferred finding

A deferral is only honest if the finding survives it, and a filed issue is what makes that
true. One issue per deferred finding — not one issue for the batch, because a batch issue is
closed when the easiest item in it is done.

Reuse an existing issue when the finding is already tracked; search before filing. Link rather
than duplicating.

Each issue carries: the finding verbatim (its failure scenario is the valuable part), the
`file:line`, a link to the pre-pass comment, and a line saying it was deferred at the merge of
PR #N. Label `bug` when it describes a defect. No `evidence-affecting` label: it gates nothing
since ADR-0064. A finding on a path in
`docs/specs/2026-07-31-evidence-affecting-paths-assessment.md` is not the same as a rule-3
evidence-*gate* finding and may be deferred normally.

## 6. Compose and post

The record must satisfy the hygiene check mechanically, so these are not stylistic choices:

- **First line contains `Override record`.** The check matches on the first line only,
  read after the leading disclosure note when the record carries one.
- **Posted after the final `request changes` pre-pass.** If the merge has already happened the
  record is late — say so in the record itself rather than papering over it. Late discharges
  the debt rule 4 re-reports; it does not satisfy rule 2's timing window, and the record
  should not read as though it did.
- **Every outstanding finding named and dispositioned**, each as `DISPUTED` with a reason or
  `DEFERRED to #N` with the issue link.
- **Two layers, like every comment (`post-comment`).** The top layer is the first line, one
  plain sentence per finding with its disposition, and nothing a reader outside the repository
  cannot follow. The findings verbatim, their `file:line`, the pre-pass link and the reasons go
  in a `<details>` block under a plain `<summary>`.

Post with `gh pr comment <n> --body-file <path>` — a file, never an inline `--body`, so the
markdown survives — after `.claude/skills/post-comment/scripts/check.sh <path>` exits 0.

Then verify it landed and conforms: run step 1's override record query again. It prints the time
and the first line of the record you posted.

## What this skill will not do

- **Post a record for a PR you did not merge.** The record is the merging human's statement.
  Compose it, show it, let them post — or post on their explicit say-so in the same turn.
- **Invent a dispute.** "Disputed" means the finding is wrong. If the human has not said why it
  is wrong, it is not disputed; it is deferred.
- **Defer a rule-3 evidence-gate finding.** See step 3.
- **Make the debt go away by lowering the bar.** If records are needed often, ADR-0007's own
  consequences section names the real fix: a pre-pass producing findings not worth answering is
  a reviewer-quality problem to solve at the source. Say so when the rate is high rather than
  smoothing it over — the friction is a signal, and this skill removes the clerical part of it,
  not the signal.
