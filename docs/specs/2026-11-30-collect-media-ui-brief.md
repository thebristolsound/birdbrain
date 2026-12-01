# Collect media UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: not approved. The design is a draft, its fourteen review answers are unread and open to a
veto, and its pull request is a draft. First the maintainer reads those answers and approves the
design. Frames drawn before that can change.
Source: [#2309](https://github.com/thebristolsound/birdbrain/issues/2309), draft pull request
[#2312](https://github.com/thebristolsound/birdbrain/pull/2312), and the [capture media design at
`4afeaec9`][design]. The design is not on `main`. Code was read at `4fb2a2ef1`.

## The problem

A Capture keeps a page as it loaded. It does not keep the page's video: a long video never arrives
whole, because a player fetches it in parts. An Operator who captures a page for its video has to
collect the video some other way, outside the Case.

The design has two parts. Part 1 keeps media that finished loading, with no control and no screen.
Part 2 lets the Operator pick one media file on a stored Capture and collect it. This brief is Part
2.

## What a retrieval is

A **Media Retrieval** is a second request, made after the Capture, often by a different program. It
records that Birdbrain or a named tool asked for an address at a stated time and received these
bytes. It does not show that the page played them, that they match what the Operator saw, or that
they are the uploader's original. No screen phrases it as a property of the Capture. Never call it a
capture, a rich capture, or a download as a term. The on-screen action is **Collect media**.

## What exists today

- Capture details has an actions menu, and the viewer has a **Download** menu that saves files the
  Case already holds (`CaptureDetailsPanel.tsx`, `CaptureDownloadMenu.tsx`).
- The Data screen lists Captures, Attachments, Images and Documents, with a strip of tabs below the
  table (`DataExplorer.tsx`).
- The VPN warning comes before a Recapture, an added address or a Wayback lookup.

## Decided by the maintainer

From #2309's body and its
[first](https://github.com/thebristolsound/birdbrain/issues/2309#issuecomment-7291062693) and
[second](https://github.com/thebristolsound/birdbrain/issues/2309#issuecomment-7292451739) comments:

1. The Operator starts the step after the Capture and picks the file.
2. The file becomes an Exhibit of its own, linked to the Capture, as soon as it arrives. It does not
   wait in the Staging Pool.
3. The picker shows a file's size, asks the Operator to confirm above 200 MB, and refuses above 2
   GB.
4. A downloading tool gets no Persona cookies. Video that needs a sign-in is refused with the
   reason.
5. The first release collects only formats that arrive as one file with picture and sound. For some
   sites that is a small, low-resolution file.

## Answered for the maintainer, open to a veto

From #2309's
[third comment](https://github.com/thebristolsound/birdbrain/issues/2309#issuecomment-7295063893):

6. Opening the picker contacts no site. A tool's listing of the page's formats runs only when the
   Operator presses a button.
7. Birdbrain's own request for a plain media file uses the Persona the Capture records.
8. A tool follows the Egress or does not start. Birdbrain bundles no tool, and runs one only from
   the path shown in Settings.
9. In a Shared Case, Birdbrain offers retrieval only on a Capture this installation authored. In any
   Case it offers retrieval only where it can name that Capture safely in the new Exhibit's record.
10. A failed retrieval stores nothing.
11. The timestamp on the new Exhibit dates the retrieval, and no screen shows it as the Capture's.
12. One line in the picker says a site's terms may forbid downloading and that the Operator decides.
    No click-through.
13. The Exhibit's kind comes from the file's first bytes: video, audio, image, or attachment.

## The picker's rows

| Row | Shows | Collecting it |
| --- | --- | --- |
| Media the Capture holds whole | Address, type, size, "held in this Capture" | Takes the file out of the Capture. Sends nothing. It is a Derived File, not a new Exhibit |
| Media the page asked for and did not finish | Address, type, and why it is missing | Birdbrain requests it again |
| A format the tool listed | Title, length, formats, and whether each is protected | The tool requests it |

## Surfaces and states

**Where it starts.** Collect media, on the Capture. Draw one placement. In a Shared Case, a Capture
another member authored; a Capture with nothing to list, such as one taken by the extension; a
Capture whose record cannot be named.

**The picker.** Opening; rows of the first two kinds; none; the tool's listing not yet run, running,
listed, refused, failed with the tool's own message; no tool installed, with what to install; a
protected format, shown and not selectable; a long address; a size that is unknown.

**Before sending.** Chosen; over 200 MB; over 2 GB; a Persona is recorded on the Capture; Egress
unreadable; proxy not answering.
[Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
the existing VPN warning comes first, since a retrieval contacts a site, and a missing Operator name
refuses it as it refuses a commit.

**Collecting and after.** Progress with a size and with none; stored, with a way to the new Exhibit;
expired address; needs a sign-in; over the limit part way; failed. The design names no cancel. Say
whether the Operator needs one.

**Data screen.** Video and audio kinds in the rail and table; the new Exhibit's properties: how it
was retrieved, when, by which tool and version, through which Egress, and from which Capture.

**Capture details.** A Capture with one retrieved file and with several.

**Settings.** The tool found, with path and version; not found; changed since the last run, which is
recorded and stops nothing.

## Build order

Birdbrain's own request comes first, with no tool. The tool's listing and Settings rows are second.
Taking a file out of the Capture, and playback, are third. Deliver the frames in that order.

## Questions for the designer

1. How does the Operator tell **Collect media** from **Download**, when one contacts a site and the
   other does not?
2. How does the picker show which rows send a request and which do not, before the press?
3. Choosing a row on a Capture with a Persona sends that identity's cookies to the site. Where does
   the picker say so?
4. How does a small, low-resolution result say it is what the site served, without reading as an
   error?
5. On the Data screen, how does a retrieved file read as a second acquisition beside its Capture?

## Out of scope

Live streams, playlists, protected media, sign-in through a tool, merging two tracks, recording the
tab, and Part 1.

## Deliverable

Frames for each state in dark and light with invented data (Persona "Harbor Desk", Case "Ferry
Line", site `ferrylog.example`), and wording for the picker's lines and every refusal.

[design]: https://github.com/thebristolsound/birdbrain/blob/4afeaec95302170ee916e1bce7866ff8dee07610/docs/specs/2026-11-30-capture-media-design.md
