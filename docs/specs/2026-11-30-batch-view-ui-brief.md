# Batch view for pasted URLs UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: not approved. Three product questions wait for the maintainer, and no recommendation is
recorded for them. They come first; draw the options so that they can be answered.
Source: [#2124](https://github.com/thebristolsound/birdbrain/issues/2124) and the
[batch capture design](2026-11-09-batch-capture-throughput-design.md), whose six steps are merged.
Code was read at `4fb2a2ef1`.

## The problem

**Paste URLs to capture** is the only way to queue many pages. An Operator pastes 25 addresses, the
dialog closes, and nothing lists them. A batch of 25 took long enough that the Captures looked lost.

## What exists today

- **The dialog** (`AddUrlsBox.tsx`): four rows of text and **Capture**. It shows no count, drops
  repeated lines without saying so, and reports a bad line only after the press. With no rejections
  it closes. Otherwise it stays, with a line such as "22 queued, 3 rejected" and the reasons.
- **The status control** (`StatusGroup.tsx`): a spinner with the number queued or running, and a
  clock with the number held. Its popover lists held Batches as "‹n› in ‹Case›", each with
  **Resume**, and "Nothing is sent until you resume them."
- **The capture log** (`CaptureHealth.tsx`): the last 50 events, all kinds mixed.
- **Underneath, already built:** every accepted address is a stored job with a state, a phase, and a
  reason when it ends badly. Cancel, retry, resume and dismiss work. No screen offers cancel, retry
  or dismiss, or lists the jobs.

## What a job can be

| State | Meaning |
| --- | --- |
| Queued | Accepted, waiting for its turn |
| Held | Queued in an earlier run of the app, or brought back by a restore |
| Running | One of seven phases: loading, scrolling, settling, artifacts, Transaction Record, PDF, storing |
| Stored | The Capture exists. It can carry a warning |
| Skipped | Refused by a rule: an excluded address; a refused address; its Case is archived or not found; or its link source was refused, for one of seven reasons in `recapture.ts`, from a different address to a source that does not verify |
| Failed | Timed out, could not render, could not store, its link source could not be checked, or the app closed |
| Cancelled | The Operator cancelled it |

## Fixed decisions

The maintainer answered 1 to 5 on 2026-11-09. The rest is how the merged steps work.

1. A held job sends nothing until the Operator resumes its Batch. A new Batch does not wait for held
   ones.
2. Only the Operator retries. Nothing retries on its own.
3. A stored job leaves the list after 7 days. A failed, skipped or cancelled one stays until the
   Operator dismisses it, retries it, or deletes the Case.
4. One job runs at a time for each site, and at most two run at once. Settings has no control.
5. The terms are Background Job and Batch. A Recapture or a captured link is also a Batch.
6. A failed or cancelled job can be retried. A skipped one cannot, because the same rule refuses it.
7. A running job can be cancelled until it starts storing. After that the cancel is refused.
8. Resume and retry pass the VPN warning and need an Operator name. Cancel and dismiss do neither.
9. A retry is a new observation at a later time.

## The three open questions

| Question | Options to draw |
| --- | --- |
| Does the dialog show the parsed list before queueing? | Yes, with the count, repeats, and lines it could not read. No, a count only |
| Does a submitted Batch stay visible, with each address's state, and cancel and retry? | Yes, or only the counts shown today |
| Where does that list live? | The dialog, the status control's popover, or pending rows in the Captures list |

Draw the third question three ways, at enough detail to compare, then one of them in full.

## States to draw

**Dialog:** empty; 1 address; 25 clean; repeats; unreadable lines; excluded addresses, which only
the app's check after the press can know; no Operator name; pasted text of several hundred lines;
queueing; the app did not answer.

**Batch list:** all waiting; two running at different phases; several waiting behind one site; mixed
endings; everything stored; stored with a warning; only failures left; held from an earlier run;
cancelling one and all; a cancel refused; retrying one and all the failures; dismissed; several
Batches in one Case; two Cases. The app closed part way: "interrupted" reads apart from a failure of
the page.

**Elsewhere:** the status control while a Batch runs, and once it ends with failures.
[Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
a Batch that ends with failures says so once, without the Operator opening anything.

Draw each in dark and light.

## Questions for the designer

1. Does the list hold every Batch, including a single Recapture, or pasted ones only?
2. How does a job that waits only because its site is busy look different from one further down the
   queue?
3. Which of the seven phases help an Operator, and which collapse to "Running"?
4. How do the list, the capture log, and Capture Health avoid saying one thing three ways?
5. The [background Persona brief](2026-11-30-persona-background-capture-ui-brief.md) adds a Persona
   picker to the same dialog and one choice covers the paste. Where do the two sit together?
6. What is in view at 440 pixels, the dialog's width today?

## Out of scope

Speed, the number at once, scheduled Recapture, automatic retry, and editing an address already
queued.

## Deliverable

Three options for the list's home, then frames for every state in one of them, and wording for each
reason in the table.
