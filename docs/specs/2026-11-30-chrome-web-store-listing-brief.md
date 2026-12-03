# Chrome Web Store listing brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: draft for the designer. The listing is decided and waits for the first release that is not a
beta, when code signing is settled too. It needs a developer account, a fee, and the store's review,
which are the maintainer's.
Source: [#1248](https://github.com/thebristolsound/birdbrain/issues/1248) and the
[public beta brief](2026-09-06-public-beta-brief.md). Code was read at `4fb2a2ef1`. Chrome's
documentation was read on 2026-11-30.

## The problem

The extension loads unpacked, in Chrome's developer mode. The people who could not do that were not
the beta audience. They are the audience for the first full release, and the store page is the first
thing some of them will see of Birdbrain.

## What exists today

- Name "Birdbrain Capture", description "Capture and preserve web pages for investigations"
  (`extension/manifest.json`).
- Icons at 16, 48 and 128 pixels (`extension/icons/`), and 1024-pixel app icons (`resources/`).
- No store artwork, screenshots of the extension for a store, or listing copy.

## What the store takes

| Asset | Requirement | Required |
| --- | --- | --- |
| Icon | 128 x 128 PNG in the extension's ZIP. A square icon's artwork is 96 x 96 with 16 pixels of transparent padding on each side. Works on light and dark. No edge drawn around it, no large shadow ([images][images]) | Yes |
| Screenshots | 1 to 5, at 1280 x 800 or 640 x 400, square corners, full bleed. The store downscales every one to 640 x 400 ([images][images]) | At least 1 |
| Small promo tile | 440 x 280 PNG or JPEG ([listing][listing]). An extension without one is shown after extensions with one ([images][images]) | No |
| Marquee tile | 1400 x 560 PNG or JPEG ([listing][listing]) | No |
| Video | A YouTube link ([listing][listing]) | No |
| Name | 75 characters at most, from the manifest ([name][name]) | Yes |
| Summary | 132 characters at most, plain text, from the manifest's description ([summary][summary]) | Yes |
| Description | An overview paragraph, then a short list of main features ([guide][guide]) | Yes ([policy][policy]) |

Advice for the two tiles: avoid text, use saturated colors, fill the whole area, assume a light gray
page behind them, and work at half size. Chrome says the tiles should show the brand and not be a
screenshot ([images][images]).

The documentation says nothing about the screenshots' file format or file sizes. The pages carry
dates from 2013 to 2024, so check the dashboard itself before export.

## Fixed decisions

1. The listing goes live at the first release that is not a beta, with code signing.
2. It says what the extension does in the build it ships with. The store refuses inaccurate or
   out-of-date listing text and images ([policy][policy]).
3. The download page then links to the listing in place of the manual steps, and **Open extension
   folder** is documented as the path for developers.

## What the copy must say

Draft for the maintainer to accept. Follow the
[writing guide](../agents/writing-guide.md): say what a mechanism shows and what it does not, with
no unqualified assurance words.

- The extension needs the Birdbrain desktop app. On its own it captures nothing.
- The Operator captures each page by hand. Passive capture is off in this build.
- A capture goes to the app on the same computer, at `127.0.0.1`.
- It runs in Chrome and Chromium.
- Birdbrain is open source.

Those are true of `4fb2a2ef1`. An accepted decision
([ADR-0034](../adr/0034-the-app-acquires-and-the-extension-is-a-companion.md)) makes the extension a
Companion that no longer takes the page itself. Its design is not approved, and the
[Companion brief](2026-11-30-companion-ui-brief.md) covers it. If it ships first, it changes the
copy, the permissions, and what a screenshot shows.

## Artwork to draw

1. Icon, checked against the store's padding and on light and dark.
2. Five screenshots. Proposed subjects: the popup on a page; the right-click capture menu; the
   capture card after a Capture; selected text becoming a Selector; and the captured page in the
   app.
3. Small tile and marquee tile.

Use invented data only, such as Case "Ferry Line" and site `ferrylog.example`. Screenshots are of
the shipping build, not of a mock.

## Questions for the designer

1. Does each screenshot read at 640 x 400, the size the store shows? The popup is 320 pixels wide.
2. How does the first screenshot say that the desktop app is needed?
3. Does the name change when the extension becomes the Companion?
4. Is one marquee worth drawing? It is needed only to be featured there.
5. Light or dark in the screenshots, and do both appear?

## For the maintainer

The privacy tab asks for a single-purpose statement, a reason for each permission, a remote code
declaration, data-use disclosures, and a link to a privacy policy ([privacy][privacy]). The
repository has no privacy policy. Writing those is not part of this brief.

## Out of scope

Other browsers' stores, code signing, the docs site pages, and translation.

## Deliverable

The artwork at the sizes in the table, proposed name, summary and description, and a caption of what
each screenshot shows.

[images]: https://developer.chrome.com/docs/webstore/images
[listing]: https://developer.chrome.com/docs/webstore/cws-dashboard-listing
[guide]: https://developer.chrome.com/docs/webstore/best-listing
[policy]: https://developer.chrome.com/docs/webstore/program-policies/listing-requirements
[privacy]: https://developer.chrome.com/docs/webstore/cws-dashboard-privacy
[name]: https://developer.chrome.com/docs/extensions/reference/manifest/name
[summary]: https://developer.chrome.com/docs/extensions/reference/manifest/description
