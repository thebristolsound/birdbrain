# Tool report UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: draft for the designer. The design is accepted; nothing is built, queued, or drawn.
Source: the [OSINT tool adapter design](2026-11-28-osint-tool-adapter-design.md),
[ADR-0061](../adr/0061-tool-reports-are-read-by-adapters-and-anchored-as-transforms.md) and
[#2299](https://github.com/thebristolsound/birdbrain/issues/2299). Code was read at `4fb2a2ef1`.

## The problem

Investigators run username checkers such as Maigret and Sherlock outside Birdbrain. Each writes a
file listing sites where an account may exist. Today the Operator can upload that file or paste its
addresses, and cannot see the site and handle beside each address, or which ones the Case already
holds. Nothing records what the tool reported.

## What exists today

The Data screen (`DataExplorer.tsx`) has a rail of groups, a table, and a strip of tabs below it for
the selected row (`ArtifactTabs.tsx`): Extracted Text, MHTML Parts, Headers & TLS, Manifest Ledger
and Properties. A tab with nothing to show is absent. Each tab can carry one short hint at its right.
A pooled file has a "not anchored" badge and **Commit** and **Discard** buttons on its row.

## What a record is

One line the tool wrote: a site, and where the tool gave them, an address and an identifier. A
record shows that the report holds this line. It does not show that the account exists, whose it is,
or that the tool wrote the file. Do not call a record a lead, hit, match, result or finding.

## Fixed decisions

1. One new tab, **Tool report**, on the Data screen.
2. It lists the records, names the adapter that read the file, and marks each address the Case
   already holds.
3. For a pooled file it is a preview, labelled "not anchored", and nothing is stored.
4. For a committed file it reads the anchored list. Birdbrain makes that list at commit without
   being asked.
5. The Operator selects records and chooses **Capture**. A record with no address is listed and
   cannot be captured. The existing VPN warning comes first.
6. Capturing from a preview is allowed. The tab says that such a Capture carries no record of the
   report, and that committing the file keeps one.
7. A file reads whole or is refused. Birdbrain shows no partial list.
8. A recognized report with no records is a success with a count of zero, and **Capture** is
   unavailable.
9. Limits: 32 MB (33,554,432 bytes) and 25,000 records.
10. A newer adapter can add a reading when the Operator asks. The tab shows the newest and says an
    earlier one exists.
11. Only the installation that authored an Exhibit can anchor a reading. On another member's Exhibit
    with no reading the tab shows an unanchored preview and offers no **Read as tool report**.
12. The tab says that the fitting Source Class is "commercial or aggregator report". Birdbrain does
    not set it. The adapter design points to the Source Class control, but the released app has
    none: only development builds handle `investigation:setSourceClass` (`ipcHandlers.ts`), and no
    screen calls it. Draw no link to a control.
13. Every field is plain text. No address in the list is a link.

## Surfaces and states

**Tool report tab, preview of a pooled file.** Reading; list with a mix of captured and new
addresses; records with no address; some selected; all selected; empty report; refused.

**Tool report tab, committed file.** Anchored list; earlier reading exists; newer adapter available;
no reading yet, with **Read as tool report**; another member's Exhibit, as a preview; stored list
fails its check, which is neither an empty list nor an unknown file.

**Refusals**, shown when the Operator asked for a reading:

| Reason | Must carry |
| --- | --- |
| Empty file | That no tool can be told from it |
| Unknown format | Which formats are read |
| Ambiguous format | That more than one adapter claims the file |
| Bad line | The line number |
| Over the size limit, over the record limit | The limit |
| Stored file missing or changed | That it does not match its recorded hash |
| No Operator name | Where to set it; nothing was recorded |

**Commit result.** Today a commit says nothing unless the Operator name is missing.

| Outcome | What shows |
| --- | --- |
| Recognized and recorded | The adapter and the record count, zero included |
| Not a report, or empty | No message |
| Recognized and not recorded | That the file is committed, and the reason |
| Could not be checked | "File committed; automatic report reading could not be checked" |
| Over the size limit | "File committed; too large for automatic report reading" |

The two quoted notices are ruled wording. In every row the file stays committed. Every row but the
second shows a notice, and the notice must not read as a failed commit.

## Questions for the designer

1. Which columns, and in what order, in the strip below the table? A report can hold
   thousands of rows, so say how it sorts, filters, and counts.
2. How does "already in this Case" look on a row, and does it open that Capture?
3. Should selecting all skip addresses the Case already holds?
4. The tab is absent when it has nothing to show. How does an Operator find **Read as tool report**
   on an older Exhibit, or learn that a pooled file was not recognized, without a tab on every
   attachment?
5. How do several commit results read when the Operator commits many files together?
6. Does one tab carry both "not anchored" and the anchored state, so that the two cannot be
   mistaken at a glance?

## Build order

The first pull request builds the preview and **Capture**. The second builds anchoring and the
commit results. Deliver the preview frames first.

## Out of scope

Running a tool, other tools' formats, creating Selectors or Subjects from records, and search.

## Deliverable

Frames for each state in dark and light with invented handles and `example` domains, including one
at the narrowest supported window, and wording for each refusal. Follow the
[copy cut plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-16-ui-copy-cut.md).
