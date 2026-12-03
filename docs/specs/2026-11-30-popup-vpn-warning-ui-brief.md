# VPN warning in the extension popup UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: draft for the designer. The behavior is ruled and ready to build; no mock exists.
Source: [#2060](https://github.com/thebristolsound/birdbrain/issues/2060) and ADR-0032. Code was read
at `4fb2a2ef1`.

## The problem

A Capture sent from the extension's popup outside a Capture Session makes Birdbrain itself contact
the site, to fetch its certificate chain. If Birdbrain uses a direct connection and saw no VPN, that
contact shows the site this computer's own address. The app warns before a Recapture, an
added address or a Wayback lookup. The popup does not warn.

## What exists today

- **The app's warning** (`VpnWarningDialog.tsx`): title "Birdbrain did not see a VPN", one sentence
  "Sites will see this computer's own connection. A VPN on your router or network does not show
  here.", and buttons **Set up a proxy**, **Stop warning on this network** and **Continue**. Closing
  it stops the contact. It has no button named Stop.
- **The popup** (`PopupApp.tsx`): 320 pixels wide. A header with a status dot, the Active Case, the
  page status, a footer with **Open in Birdbrain**, and an action row with **Stop session** and
  **Capture now**. Refusals show as one line of text under the page status.

## Fixed decisions

1. The popup asks the app whether a warning is due before it sends anything. The app decides and
   remembers the answer.
2. The warning shows only outside a Capture Session, and once per Case in a run of the app.
3. Three choices: continue, stop warning on this network, or stop.
4. Continue, or stop warning on this network, sends the Capture. Stop sends nothing and says so.
5. Where the network cannot be identified it cannot be muted, so that choice is absent. The app's
   dialog then says "This network cannot be identified, so it cannot be muted."
6. The warning never blocks. Continue always sends.
7. Nothing about the warning or the answer enters the signed record.

## States to draw

1. Asking the app whether a warning is due, after **Capture now** is pressed.
2. The warning with all three choices.
3. The warning on a network that cannot be muted.
4. Stopped: nothing was sent.
5. Sending, then captured, after Continue.
6. The app did not answer the check. The issue does not name this state.
   [Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
   nothing is sent, as the popup does today when Birdbrain does not answer.
7. No warning due: the popup as it is now, for comparison.

Draw each in dark and light. The popup closes when the Operator clicks elsewhere.
[Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
that counts as Stop, as closing the app's warning does. Show what they see on opening it again.

## Questions for the designer

1. Does the warning replace the popup body, cover it, or take the place of the action row?
2. Which choice is the primary button, and which takes keyboard focus? The app draws **Continue** as
   the primary.
3. The existing action row holds **Stop session**. How does the Stop in this warning avoid being
   read as that?
4. The app's dialog offers **Set up a proxy**. The ruling does not name it for the popup. Is a link
   to the app worth its space, or left out?
5. Do the three labels fit at 320 pixels, or do they stack?

Say the warning in the app's words where they fit. A different wording in the popup for the same
fact needs a reason.

## Out of scope

The right-click capture menu, which the ruling did not cover, a warning inside a Capture Session, and
changes to the app's dialog.

## Deliverable

One frame per state, with exact wording for states 2, 3, 4, and 6.
