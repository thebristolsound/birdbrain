---
name: post-comment
description: The shapes for every comment an agent posts to a GitHub issue or PR (cycle claim and release, pre-pass verdict, review reply, give-up and defect filing, friction notes, anything else), and the linter that checks a comment file before it is posted. Referenced by the dispatch skill and the reviewer.
---

# post-comment

Every comment an agent posts has a shape, a line cap, and no content it does not own.
`template.md` in this directory holds one example per kind. The kind is read from the first
line, so the first line is the contract.

## Two layers

A comment is a plain-language top layer plus collapsed detail:

- **Top layer.** What a reader who has never seen this repository's tooling needs: the
  outcome, the ask, the finding in words. No code spans, file names or paths, commit ids,
  ADR numbers, tool names, or repository terms such as pre-pass, preflight, lint, typecheck,
  worktree, merge base, diff coverage or sha. The linter checks those as proxies for jargon.
- **Detail.** Everything else, inside one or more `<details>` blocks: a one-line `<summary>`
  in plain words, a blank line, then whatever the author finds most effective (tables with
  `file:line`, commit ids, commands, traces, fenced output). No line cap applies inside, and
  the block is where fenced blocks are allowed. Blocks do not nest and hold no `##` heading.

Line caps count the top layer only. The `<summary>` text is visible when collapsed, so it is
checked as top layer.

## The kinds

| kind | first line | top-layer cap | detail | rule |
|---|---|---|---|---|
| bot trigger | `@codex review`, `@codex security review` | 1 line | none | the command alone |
| cycle claim | `Cycle claim: PR #<n>` | 3 lines | optional | which action is claimed |
| cycle release | `Cycle release: PR #<n>` | 2 lines | none | none |
| pre-pass verdict | `**Review verdict: <verdict>**` | 10 lines | required | at most 5 numbered findings, one plain sentence each; the block's summary starts `Full report`, and the commit id goes inside the block on its `Reviewed commit:` line, never in the summary |
| review reply | `Applied.`, `Applied in the description.` or `Not applied: <one sentence>` | 1 line | commit for `Applied.` | one reply per thread, nothing else |
| keyed replies | free, naming the review it answers | 20 lines | required | one numbered plain sentence per finding; the block holds one entry per finding, `**<verdict comment id>-finding-<n>**` on its own line and a review reply under it |
| give-up or defect | `Give-up: <one clause>` or `Defect: <one clause>` | 10 lines | required | `**What:**` on top; `**Where:**` as `file:line` and `**Reproduce:**` inside the block |
| friction notes | `Friction notes: dispatch cycle` or `Friction notes: PR review` | 12 lines | required | one numbered plain sentence per note; a block under `<summary>Each note in full</summary>` holds one table row per note; at most 3 notes per agent |
| anything else | free | 20 lines | optional | none |

Keyed replies answer a pre-pass verdict, which has no thread to reply into, in one comment.
A row of the verdict's test-pass table, numbered `T<n>`, is keyed
`**<verdict comment id>-finding-T<n>**`.
The linter reads it as `anything else`, so the entry rules are the author's to keep;
`scripts/review-outcomes.mjs` reads the keys to tally what happened to each finding.

`<verdict>` is `approve for human review` or `request changes`. The full pre-pass report goes
on the PR inside the verdict's `<details>` block, collapsed under `Full report`; when it
exceeds GitHub's comment limit, the block holds the findings table and a `Full report: <link>`
line instead. It never goes in the open and never as a second comment.

Friction notes (ADR-0050) go only to the tracking issue, and only a workflow step posts them;
the session writes the file. The table header is `| # | from | kind | anchor | cost | fix |`.
`from` is `dispatcher`, `implementer`, `reviewer` or `pr-review`, and `kind` is `friction`, `re-derived` or
`confusing`. The anchor is a heading, script, command or workflow step, never a line number.
The cost is what the run did to recover, and a note without one is not written. The fix is the
one-line change to the anchor, or `unknown`. A run with no notes writes no file.

The two cycle first lines and the override record's first line are read back by scripts
(`cleanup.sh`, the override hygiene check), so they are exempt from the plain-language check.
A bot trigger is read back by the review bot it names, so it is exempt the same way.

In a scheduled cycle, where `BIRDBRAIN_DISPATCH=1`, a claim also names its run, because
`cleanup.sh` undoes no claim that does not name its own. A claim is a cycle claim, or a comment
whose first line is `Dispatch slot claimed for this issue; a cycle is starting.` The linter then
requires the line `<!-- dispatch run: <id> -->`, with the id from `DISPATCH_RUN_ID`, on the top
layer. A claim made anywhere else carries none.

Rules for every kind:

- No `Co-authored-by` and no platform footer. You author the comment; the
  platform may append its own footer afterwards, which is tolerated.
- A comment posted under the maintainer's account starts with the two-line
  `> [!NOTE]` / `> Written by <model> via <harness> on behalf of Matt.` disclosure and a
  blank line, with the model ID and harness filled in. The older
  `> <Agent> responding on behalf of Matt.` second line still passes. The
  linter drops it before checking, so it counts toward no kind or cap and the kind's first
  line is the one after it; a second copy, or one that is not first, fails.
- Fenced blocks only inside a `<details>` block. Test output and coverage figures belong in
  the PR body's Verification block.
- Name only actions you took and states you observed after taking them. A label another
  actor applies or a check CI will run is a handoff, never an assertion.

## How to post

1. Write the comment to a file. For a `gh api ... -X POST --input <file>` write, the file is
   JSON with a `body` field; the linter reads that field.
2. Run `${CLAUDE_SKILL_DIR}/scripts/check.sh <file>` and fix the file until it exits 0.
3. Post with `--body-file <file>` (or `--input <file>`). Never `--body`.

## The hook

`scripts/check.sh` runs as a `PreToolUse` hook on `Bash`, registered in `.claude/settings.json`
beside the commit and PR body hooks. It acts only when the hook payload's `agent_type` is in
the `bound=` list at the top of the script (`birdbrain-implementer` today), or when
`BIRDBRAIN_DISPATCH=1`, which `.github/scripts/dispatch/run.sh` sets for every session of a
scheduled cycle. A local dispatcher and the reviewer invoke it by instruction in step 2 above. It acts on `gh issue comment`,
`gh pr comment`, their `agh` forms, and `gh api` POSTs to a `/comments` or `/replies` endpoint,
linting the `--body-file` or `--input` file and blocking `--body`.

`scripts/lint-comment.mjs` imports the layer parser and plain-language check from
`../post-pr-body/scripts/layers.mjs`, so both surfaces read the same rule.
`scripts/test-check.sh` runs the fixtures under `scripts/fixtures/` through both paths.
