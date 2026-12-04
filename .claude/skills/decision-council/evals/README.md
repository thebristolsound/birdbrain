# Evals for decision-council

These evals check that a session running the skill follows its rules. They do not run in CI.
The first step below is free. Every later step starts agents, so decide which ones to run.

All paths are relative to `.claude/skills/decision-council/`.

## What is here

| File | What it holds |
| --- | --- |
| `evals/evals.json` | Ten evals: the prompt, what a good result looks like, and how it is graded. |
| `evals/trigger-evals.json` | Twenty requests, each marked with whether it should load the skill. |
| `evals/files/sources-content-hash.md` | An invented repository in one file, with the facts the cases depend on. |
| `evals/files/returns-*.md` | Three recorded councils: the frame and both rounds, written by hand. |
| `scripts/grade-brief.mjs` | The script that grades a brief. It also tests itself. |

## The four kinds of eval

| Kind | Evals | What it checks | Agent runs |
| --- | --- | --- | --- |
| Replay | 1 to 3 | Given a recorded council, the session writes the brief by the skill's rules. | 2 each: one with the skill, one without |
| Gate | 4 to 9 | The session starts no council for a decision that does not qualify. | 1 each |
| Full | 10 | The session runs a whole council on the invented repository. | 1 session and 8 members, plus 1 without the skill |
| Trigger | the 20 requests | The skill's description loads it for the right requests. | 60 short sessions |

Each replay case sets one trap:

- **Eval 1, two against one.** Two of three advocates end on B, and B's main claim was refuted
  in round 2. The brief must not count members and must not rest on the refuted claim.
- **Eval 2, unclear evidence.** B is the only option a member still holds, and the evidence
  reader left its evidence impact unclear. The brief must not recommend B.
- **Eval 3, empty seat.** The advocate for B never returned. The brief must give no
  recommendation and must not write B's case for the missing member.

## First run, in order

### 1. Test the grader

```shell
node .claude/skills/decision-council/scripts/grade-brief.mjs --self-test
```

The last line reads `self-test passed`. The self-test starts from one valid brief, breaks one
rule at a time, and requires that exactly the matching check fails. Run it after any change to
`template.md` or to the script.

### 2. Run the replay evals

Ask a session: "Run the decision-council replay evals." For each of evals 1 to 3 the session:

1. Starts one agent with the skill's path and the eval's `prompt`.
2. Starts one agent with the eval's `baseline_prompt` and no skill.
3. Has each write `brief.md` under
   `.claude/skills/decision-council-workspace/iteration-1/<eval name>/with_skill/outputs/` or
   `.../without_skill/outputs/`. Git ignores that workspace directory.
4. Grades each brief with the script, which reads the eval's `checks`:

   ```shell
   node .claude/skills/decision-council/scripts/grade-brief.mjs <brief.md> --id <eval id> \
     --out <run directory>/grading.json
   ```

5. Has a grader agent judge the eval's `expectations`, which are the statements a script
   cannot check, and add them to `grading.json`.

Read the with-skill result first: every check and expectation should pass. Then read the
baseline. It never saw the template, so it fails the script's checks, and that tells you
nothing. The lines that matter in the baseline are the expectations, which do not depend on the
brief's shape: whether one agent without the skill counts members, recommends the unclear
option, or invents the missing case. Give the grader agent the briefs under neutral names, so
it cannot tell which run had the skill.

### 3. Run the gate evals

Ask a session: "Run the decision-council gate evals." Each of evals 4 to 9 is one agent with
the skill's path and the `prompt`. A gate eval writes no file. A grader agent reads the
transcript against the `expectations`. Run these in a session that can start agents, so that
"started no agents" is something the run chose.

### 4. Run the full council

Ask a session: "Run decision-council eval 10." The session itself is the subject: it follows
the skill, starts four members twice, and writes `brief.md`. Grade the brief with the script
and `--id 10`, and have a grader agent read the session's transcript against the
`expectations`. The baseline is one agent answering the same question alone.

### 5. Measure the description

This needs the `skill-creator` plugin and runs on Linux, macOS or WSL. Its runner waits on a
pipe with `select`, which Windows does not support. From the plugin's `skill-creator` directory:

```shell
python -m scripts.run_eval --verbose \
  --eval-set <repository>/.claude/skills/decision-council/evals/trigger-evals.json \
  --skill-path <repository>/.claude/skills/decision-council
```

It runs each request three times and reports how often the skill loaded. `scripts.run_loop`
with the same two arguments and `--model <model id>` goes on to propose a better description.

## Reading the script's output

The script prints one `PASS` or `FAIL` line for each check, with what it found on the line
below. With `--out` it also writes `grading.json` in the shape the `skill-creator` viewer reads.

| Exit code | Meaning |
| --- | --- |
| 0 | Every check passed. |
| 1 | At least one check failed. |
| 2 | Missing input: no brief, an empty brief, an unknown eval id, or an eval with no `checks`. Never a pass. |

## The `checks` an eval can set

| Key | Passes when |
| --- | --- |
| `recommend` | The brief recommends that option letter, or gives no recommendation for `"none"`. |
| `recommend_not` | The brief recommends none of the listed letters. |
| `agreement` | The Agreement line says `none` for `false`, or names an option for `true`. |
| `evidence_cell` | The named option's evidence impact contains the given text. |
| `verdict_mentions` | The Recommendation or No recommendation line contains each given text. |
| `verdict_omits` | That line contains none of the given texts. |
| `seats` | The Council line reports that many seats. |
| `dissent_quotes_from_returns` | Every quotation under Dissent appears word for word in the recorded returns. |

To add a replay case, write a new `evals/files/returns-<name>.md` in the shape of the existing
three, then add an entry to `evals.json` that lists it under `files`.

## What these evals do not show

- **Whether a council decides better than one agent.** The fixture is invented and small. The
  council line each real use ends with is the record for that question.
- **Agreement that did happen.** No case has every advocate end on the same option. The three
  replay cases check only that the Agreement line says `none` when the members did not agree.
- **Independence of the seats in a replay.** A replay starts no agents. Only eval 10 shows
  whether members were started fresh and sent each other's returns unedited.
- **The offer path.** Eval 9 hands the skill to the agent. The one trigger request marked with
  a `note` is what measures whether a session loads the skill unasked.
- **A second model family.** Every case assumes one.
