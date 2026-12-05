# Decision council shapes

Angle brackets mark what you fill in. Every heading and label stays as written, so a missing
part shows as an empty section instead of disappearing.

## Frame (sent to every member)

```
Question: <the decision in one sentence, ending in a question mark>

Options
A. <name>: <the same number of sentences for each option, in its supporter's words>
B. <name>: <...>

Constraints
- <constraint> (<document, ADR or file:line it comes from>)

Hard to reverse
- A: <what choosing A makes hard to undo, or "nothing">
- B: <...>

Not yet checked
- <a fact the decision depends on that nobody has read or run>

Your seat: <advocate for A | advocate for B | evidence reader>
```

## Round 1 return, advocate

```
Seat: advocate for <option>
Position: <one sentence>
Reasons
1. <reason> (<citation>, or "opinion")
2. <...>
3. <...>
Worst cost of this option: <one sentence> (<citation>, or "opinion")
I would give this option up if: <a fact someone could check>
Could not check: <what, and why>, or "nothing"
```

## Round 1 return, evidence reader

```
Seat: evidence reader
A. <option>
  Changes what is proved: <what a capture, hash, signature, timestamp, manifest chain, export
  or verification would prove differently, or "nothing">  (<citation>)
  Earlier packages still verify: <yes | no | unclear>  (<citation>)
  Blocking-tier files touched: <paths from the assessment, or "none">
B. <...>
Could not check: <what, and why>, or "nothing"
```

## Round 2 return, advocate

```
Seat: advocate for <option>
Claims I checked and found wrong
- <seat>, "<the claim>": <why it is wrong> (<citation>)
Claims I concede
- <seat>, "<the claim>"
Now: <hold <option> | change to <option> | abstain>, because <one sentence>
```

## Round 2 return, evidence reader

```
Seat: evidence reader
- <seat>, "<the evidence claim>": <confirmed | refuted | unclear> (<citation>)
Evidence impact after round 2
- A: <settled: what it is | unclear: the check that would settle it>
- B: <...>
```

## Brief (shown to the maintainer)

Write it in plain words. A ticket, ADR or label name may follow a description in parentheses and
never stands in for one.

A table cell holds at most 40 words, and every other line at most 50. A citation counts as a
word. A point that does not fit gets its own line in the section it belongs to. A quotation
under Dissent may be part of what the member wrote, as long as the words are the member's.

Every line under "What would change the recommendation" is one fact, the arrow, and an option
other than the recommended one, or `none` for a fact that would withdraw the recommendation.
A fact that keeps the recommendation gets no line, and neither does an option that no fact
points to.

```
## Decision brief: <the question>

**Agreement:** none.
<or> **Agreement:** every advocate ended round 2 on <option>. <the frame may have leaned, or the
decision may not have needed a council>

**Recommendation:** <option>, because <one sentence that cites a surviving claim>.
<or> **No recommendation:** <the empty seat, or the evidence impact that is not settled>.

| Option | Strongest argument that survived | Worst cost its advocate named | Evidence impact |
| --- | --- | --- | --- |
| A. <name> | <...> | <...> | <settled: ... or unclear> |
| B. <name> | <...> | <...> | <...> |

**More about one option**
- <option letter>: <a surviving fact its cells could not hold> (<the seat that raised it>)
<or> None.

**Between the options**
- <a difference between two options that survived round 2> (<the seat that raised it>)
<or> None.

**Outside the options**
- <a route outside the argued options that no member refuted> (<the seat that raised it>)
<or> None.

**Dissent**
- <seat>, still for <option>: "<its own words>"
<or> None.

**What would change the recommendation**
- <a fact someone could check> -> <the option it would point to, or "none">

**Not settled**
- <a claim the sources did not decide, and what would decide it>, or "nothing"

**Council:** <n> seats, <n> agent runs, <model families that sat>. Not argued: <options, or "none">.
```

## Council line (end of turn)

```
Council: <the question>. Recommended <option or "none">; the maintainer chose <option>. <n> agent runs.
```
