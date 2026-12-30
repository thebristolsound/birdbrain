# Persona is a provenance axis beside Operator, not a facet of it

**Status:** Accepted

**Date:** 2026-09-19

**Amended 2026-09-28 by [ADR-0032](0032-route-app-egress-but-do-not-disguise-the-browser.md):**
routing Birdbrain's traffic through a proxy or Tor is allowed and recorded as the Egress.
Changing the user agent stays excluded, now for the measured Cloudflare breakage rather than as
evasion, and fingerprint impersonation stays excluded.

**Amended 2026-09-30 by
[ADR-0034](0034-the-app-acquires-and-the-extension-is-a-companion.md):** a witnessed Capture
under a Persona is a `launched` Capture in a browser Birdbrain started with that Persona's
profile, not a Capture in an Electron window, and the `persona-window` method is withdrawn. A
Persona may hold one browser session per engine, both seeded from the same cookie import. The
registry, the frozen label, and the Manifest fields are unchanged.

**Corrected 2026-10-11 by the
[Persona cookies at-rest assessment](../specs/2026-10-11-persona-cookies-at-rest-assessment.md):**
a running build stores a Persona's cookie values unencrypted, because Electron's
`EnableCookieEncryption` fuse is off in the build Birdbrain ships. "No secrets beyond the browser
session" now says so and no longer credits the OS key. Turning the fuse on is #88.

**Amended 2026-10-17 by
[ADR-0052](0052-import-persona-cookies-from-installed-browsers.md):** a Persona's cookie import
reads a cookie file or a browser installed on the Operator's machine. A browser import takes the
sites the Operator picks, or every site when the Operator states that the source browser profile
serves this Persona alone. "Three mechanisms, one attribute" names both sources. "No secrets
beyond the browser session" now covers the temporary copy of the source browser's cookie
database that a browser import reads.

**Amended 2026-10-31 by the maintainer's ruling on #1498:** the Persona fields raise the
manifest schema number, as every other field added to a `capture` entry does, so a verifier
too old to read them says so instead of reporting a broken record. "Optional Manifest fields"
and the considered options say so.

**Amended 2026-12-27 by the maintainer's ruling on
[#2451](https://github.com/thebristolsound/birdbrain/issues/2451):** deleting a Persona removes its
launched browser profiles, then clears its browser session, then hides the Persona. When the
profiles cannot be removed, the imported cookies stay and the Persona stays listed. "Deletion is
soft" says so.

**Amended 2026-12-29 by the maintainer's ruling on
[#543](https://github.com/thebristolsound/birdbrain/issues/543):** an export names the Persona of
a background Capture. The report and the single-Capture PDF print its label with "persona session
used", and the certification has one general sentence without the label. All three take the
Persona only from a signed entry whose chain verifies. Two points stay open: whether an export
says where a Persona's cookies came from, and whether a Persona is tied to single Cases.

Resolves #542 and #544 under map #541. Grilled and confirmed by the maintainer on 2026-09-19;
the working plan is [`docs/plans/2026-09-19-persona-cookie-import.md`](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-09-19-persona-cookie-import.md).

## Context

Two audiences need captures of signed-in pages. Most users want their own logged-in view of a
site. The round-1 group (#284) works under pseudonyms and needs the app never to confuse, leak,
or mis-attest which identity was active. The Manifest attests who was present, so whatever a
persona is decides what every Manifest Entry says. Three shapes were on the table: a facet of
Operator (the Operator record gains an "acting as" field and `operatorName` carries the
persona), a per-Case declaration (each Case lists the personas it may use), or a per-install
registry stamped on each Exhibit.

## Decision

**A Persona is a per-install registry entry and a per-Exhibit provenance attribute, orthogonal
to Operator.** The Operator stays the human and is recorded on every entry as today. A Persona
adds `personaId` and `personaLabel` beside it; it never replaces `operatorName`. Registration
is installation-wide, like a Tag. Per-Case binding is deferred to the export-disclosure
decision (#543).

**The label is frozen at acquisition.** The row and the Manifest Entry keep the label the
Persona had when the Exhibit was acquired. A rename never rewrites either.

**Deletion is soft.** Deleting a Persona removes its launched browser profiles, clears its browser
session's storage and hides it from pickers, in that order; the row stays so historic Exhibits
keep their label. Clearing the cookies is the security action. A deletion whose profiles cannot be
removed stops before it, so the cookies stay and the Persona stays listed (#2451).

**Three mechanisms, one attribute.** A background Recapture or add-URL render may run through a
persistent Electron session seeded for the Persona by a cookie import, which reads a cookie file
or a browser installed on the Operator's machine (ADR-0052), or by a sign-in window the user
completes by hand. The same window is a persona browser: the user navigates with the
session and captures the page in front of them, an operator-witnessed Capture with the method
`persona-window`. An extension Capture can only declare the Persona the operator says the tab
was signed in as. The Manifest wording differs: "persona session used" for the unattended
render, "captured in a persona window" for the second, "persona declared by operator" for the
third.

**Terms-of-service exposure is the user's.** The #545 spike found that Meta, X and LinkedIn
forbid automated access to the logged-in service. The maintainer ruled on 2026-09-19 that a
user working a sock account accepts that risk, so no platform is refused by the tool. The
tester guide carries the disclosure. Fingerprint or user-agent spoofing stays excluded: it is
evasion, and the research also shows it breaks Cloudflare challenges.

**No secrets beyond the browser session.** Cookie files are read, loaded into the session, and
discarded; their bytes are never copied under the install. In a browser import (ADR-0052),
Birdbrain reads a temporary copy of the closed source browser's cookie database, loads the
cookies of the sites the Operator picked into the session, and deletes the copy afterwards.
Until then the copy holds the cookie values of every site in the source profile, as plaintext
for a Firefox source. Passwords are never stored. Apart from that temporary copy, the only copy
of a cookie value is Chromium's own store for that session, the partition's `Cookies`
database under the user-data folder, and it holds the values unencrypted: Electron's
`EnableCookieEncryption` fuse is off in the build Birdbrain ships, so neither the operating
system key nor `safeStorage` protects them. Turning the fuse on is #88. Settings shows the #414
warning, which says the cookies are unencrypted, on every machine (#1824, ruled 2026-11-05).

**Optional Manifest fields, at the next schema number.** `personaId` and `personaLabel` are
optional on `capture` entries and on `exhibit` entries whose origin is `extension`, `background`
or `extension-image`. `derivation` entries carry nothing: a derivation is computed offline and
inherits from its parent. An entry that carries either field stamps the manifest schema number
that introduces them, the next one free when their verifier step merges, so a verifier from an
earlier release reports the entry as from a newer schema instead of as malformed. An entry
without them keeps the number it stamps today, and existing chain hashes are unchanged. The
verifier is strict, so the release that teaches it the fields ships before any build writes them
(the ADR-0023 sequencing).

**The term is Persona everywhere**, domain model and UI, framed as a signed-in browser
identity, yours or a pseudonym.

## Considered options

- **Facet of Operator.** Rejected: `operatorName` would stop naming the human, and every
  Exhibit from a pseudonymous session would mis-attest who was present, the exact failure the
  map exists to prevent.
- **Per-Case declaration.** Real value for a security-strict team, but it forces the registry
  to be per Case and duplicates every Persona across Cases. It can be layered on the per-install
  model later; starting with it cannot be undone as cheaply.
- **No schema bump.** Chosen on 2026-09-19 and reversed on 2026-10-31. The strict-parse hazard
  and the ship-verifier-first sequencing are identical either way, but without a bump a stale
  verifier reports a Persona entry as a broken record, where every other field added to a
  `capture` entry gets the "newer schema" outcome.

## Consequences

- The `capture` and `exhibit` entry schemas, the capture row, `captureLifecycle.ingest`, the
  shared verifier and the standalone verifier all change; each is evidence-affecting.
- Extension captures carry a claim the app cannot check. Export and report wording (#543) must
  keep the two grades distinct.
- The threat-model delta (#546) owes the guarantees: cross-persona linkage on disk, cookie
  theft at rest, wrong-persona capture, and what is not promised (OS-level isolation, network
  attribution, bot detection).
- Whether an unattended Electron render survives the four social platforms' detection is still
  unmeasured (#545 probed the fingerprint, not an authenticated session); it gates the
  unattended mechanism only. The persona window, the declared label and the registry do not
  wait on it.
- `CAPTURE_METHODS` grows by one value, which the verifier learns before any build writes it.
