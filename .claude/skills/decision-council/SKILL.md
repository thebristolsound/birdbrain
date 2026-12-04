---
name: decision-council
description: Prepare a decision brief for a design decision the maintainer must make. Independent agents each argue one option and cross-examine the others, then the session reports the options, each position, the dissent that survived and what would change the recommendation. Use when the maintainer asks for a decision council, a second opinion or a decision brief on a new dependency, a schema migration, an evidence-path design, a product decision with no precedent, or two documented rules in conflict. Also load it before asking the maintainer to choose between designs of one of those kinds, to offer a decision council in one line without starting it. The bare word "council" belongs to the maintainer's own review skill, not this one. Not for reviewing a diff.
---

# decision-council

A session that reaches a decision it must ask about puts one agent's recommendation in front of
the maintainer. This skill puts a brief there instead: each option argued by an agent assigned
to it, each case attacked by the others, and the disagreement that is left written down. The
council prepares the decision. The maintainer makes it.

## When to run it

Run it when the maintainer asks, by name or in words such as a decision council, a second
opinion or a decision brief. The bare word "council" calls the maintainer's own review skill, not
this one. A session that reaches a qualifying decision unasked asks its question as before and
adds one line that offers a decision council. It does not start one: two options cost six agent
runs and three cost eight, and starting that spend is the maintainer's decision (ADR-0029).

A decision qualifies when both of these hold:

- `CLAUDE.md` lists it after "Still ask for" under "Interactive sessions: standing approvals",
  and it is a choice among designs: a new dependency, a schema migration, a design on the
  blocking tier of `docs/specs/2026-07-31-evidence-affecting-paths-assessment.md`, a product or
  UX decision with no repository precedent, or two documented rules in conflict.
- At least two options each have a case a careful engineer could make.

| Not a council decision | What to do instead |
| --- | --- |
| A decision in a pre-approved class (ADR-0015) | Take the grounded recommendation and log it. |
| A yes or no on a destructive act, on spend or on publishing | Ask the plain question. |
| A taste-only call | Ask the plain question. Agents arguing taste add volume and no evidence. |
| A merge, an evidence sign-off, the `queued` label, the `evidence-affecting` call on an issue, an override record's dispositions | Nothing. Each is the maintainer's own act (ADR-0005, ADR-0007, ADR-0028, ADR-0041). |
| A diff to review | The review fleet (ADR-0057) or `birdbrain-reviewer`. |
| A decision met by a job nobody watches | `docs/agents/background-jobs.md`. No maintainer is present to read a brief. |

## Steps

Each shape named below is in [template.md](template.md).

1. **Frame.** Write the frame from sources you read in this session: the question in one
   sentence, two or three options, the constraints with the document or `file:line` each comes
   from, what each option makes hard to reverse, and the facts nobody has checked. Give every
   option the same number of sentences, in the words its supporter would use. Leave your own
   leaning out. With more than three options, argue three and list the others in the brief as
   not argued. Done when a reader could not tell from the frame which option you prefer.
2. **Seat the council.** One advocate for each option, and one evidence reader with no option.
   Start each as a fresh subagent, never a fork of this session, because a fork carries your
   leaning. Use a read-only agent type when the harness has one. Each member gets the frame, its
   seat and the rules under "What every member is told", and nothing else. Seat a member on a
   second model family only when the maintainer asked for one.
3. **Round 1, positions.** Start every member in one message, in the foreground. Each returns the
   round 1 shape. Done when every seat has returned its shape; see "A seat that returns nothing".
4. **Round 2, cross-examination.** Send each advocate the other members' round 1 returns, whole
   and unedited, because your summary would carry your leaning. Send the evidence reader every
   advocate's return. Continue a member where the harness can message it; otherwise start a fresh
   one and include its own round 1 return. Each returns the round 2 shape. The council stops
   here. It has no third round.
5. **Rule on what is still disputed.** For a claim one member cited and another refuted with a
   citation, read both sources yourself. The claim survives, falls, or goes under "Not settled"
   when the sources do not decide it. A claim with no citation is an opinion and settles nothing.
6. **Write the brief** in the brief shape, under the rules in "How the recommendation is made".
7. **Ask.** Show the brief in full, then ask one question with `AskUserQuestion`: the question
   from the frame, each argued option as a choice, the recommended one first. The question must
   stand without the brief on screen. Change nothing the decision governs before the answer.
8. **Report.** End the turn with the council line from the template, which records whether the
   maintainer chose the recommended option. That line is how anyone later measures whether the
   council changes decisions.

## What every member is told

- Read the repository. Write nothing, post nothing, file nothing, start no agents.
- Cite a document or a `file:line` for every statement of fact. Mark anything else as opinion.
- An advocate makes the best case for its option, names that option's worst cost, and names the
  fact that would make it give the option up.
- The evidence reader takes no side. It reads `CONTEXT.md`, ADR-0004 and the evidence-path
  assessment, then says for each option what a capture, hash, signature, timestamp, manifest
  chain, export or verification would prove differently, and whether a package an earlier
  version exported would still verify. In round 2 it marks each advocate's evidence claim
  confirmed, refuted or unclear.

## How the recommendation is made

- **No vote.** How many members favour an option decides nothing and is not reported as a
  tally. The recommendation cites claims that survived round 2 and step 5, and only those.
- **Unclear is not cleared.** An option whose evidence impact the evidence reader left unclear
  is not recommended. The brief names the check that would settle it.
- **Dissent stays in.** Every position a member still holds against the recommendation appears
  in that member's own words.
- **A surviving point is not dropped.** The table holds one argument, one cost and one
  evidence impact for each option, in cells of limited length, so a point that fits no cell is
  lost unless the brief gives it a line. A fact about one option that survived round 2 and
  step 5 goes under "More about one option". A difference between two options that survived
  goes under "Between the options". A route that is none of the argued options, which a member
  raised and no member refuted, goes under "Outside the options". Each line names the seat that
  raised it. The brief reports such a route and does not weigh it, because no member argued
  for it.
- **Short lines.** The template limits the words in a cell and in a line. A point that runs
  over is split into lines in the sections above, not cut and not packed into one sentence.
- **Agreement is a finding.** The brief's `**Agreement:**` line, directly under the heading,
  says `none` unless every advocate ended round 2 on the same option. When they did, the line
  names that option, because the decision may belong to a pre-approved class, or the frame
  leaned. An advocate that abstained did not end on an option.

## A seat that returns nothing

Missing input fails. Start a member again once when it errors, returns nothing, or returns
another shape. When the seat is still empty, the council is incomplete: the brief names the
seat, gives the options and what the other members returned, and carries no recommendation.
Never write a missing member's position for it, and never count an empty seat as agreement.

## What the brief is not

- **A decision.** Nothing the brief recommends is carried out before the maintainer answers.
  The standing approval for recommended options (ADR-0015) does not cover these decisions.
- **A record.** When the answer is hard to reverse and would surprise a later reader, say that
  it belongs in an ADR, and write the ADR only when asked.
- **A source of issues.** A defect a member notices goes in the brief under "Not settled" or in
  the end-of-turn report. The filing rule in `CLAUDE.md`, "Issue tracker", still applies.
