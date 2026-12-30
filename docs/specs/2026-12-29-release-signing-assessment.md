# Signing public releases: assessment

**Date:** 2026-12-29

**Status:** Open. It recommends one way to sign on each system and what to buy first. It buys
nothing, files nothing, and changes no workflow.

**Owner:** Matt Donovan

**Issue:** [#274](https://github.com/thebristolsound/birdbrain/issues/274)

**Read at:** commit `e7f556484`, and each outside page on 2026-12-29. "How the sources were read"
says which of those pages came from a stored copy.

This assessment covers the signature on the installers. It does not cover the key that signs a
Case's Manifest ([#588](https://github.com/thebristolsound/birdbrain/issues/588)), and a signed
installer proves nothing about a Capture.

## The answer

**When is settled.** Matt ruled on 2026-09-06 that releases are signed and notarized at the first
non-beta tag ([public beta brief](2026-09-06-public-beta-brief.md), "Three later triggers"). This
document does not reopen that. Until then releases stay unsigned, and every one stays a pre-release
([ADR-0008](../adr/0008-public-release-decisions.md), Decision 3).

**How is what this document recommends:**

| System | Recommendation | Cost per year | If it is not open to Matt |
| --- | --- | --- | --- |
| Windows | Microsoft's Artifact Signing, as an individual | About 120 USD (9.99 USD a month) | SSL.com's certificate for individuals with its cloud signing, 309 USD |
| macOS | Apple Developer Program, as an individual, with a Developer ID certificate and notarization | 99 USD | None. Apple is the only issuer of Developer ID certificates |

The total is about 219 USD a year, before tax.

Four findings matter more than the price:

1. **Where Matt lives decides the Windows route.** Artifact Signing takes individuals only in the
   United States and Canada. The repository does not record where he lives, so he has to check.
2. **Signing does not end the Windows warning on the first signed release.** A signature puts a
   name on the warning. The warning stops when enough people have installed the file or its
   publisher's other files.
3. **The signing credentials must not go in the `paid-runs` environment.** Eight workflows name
   that environment today, and some of them run agents.
4. **An individual's certificate shows a legal name.** Everyone who opens the file's properties can
   read it. Changing to a company later changes the publisher, which costs work on Windows updates.

## What users see today

No new test was made on a Windows or Mac machine for this assessment. These facts come from the
pages that already describe them.

- **Windows.** SmartScreen warns about an unrecognized app. The user selects **More info**, then
  **Run anyway** ([Download Birdbrain](https://docs.birdbrain.cc/docs/download), "Install on
  Windows"). Updates install in place. Microsoft adds that a company policy can remove the
  choice to continue, that each unsigned version starts again with no reputation, and that Smart
  App Control on Windows 11 blocks an unsigned file with no good reputation
  ([SmartScreen][ms-smartscreen]).
- **macOS.** macOS blocks the first launch and may say that the app is "damaged and can't be
  opened". The user clears the quarantine with a Terminal command (same page, "Install on macOS").
  The app does not install updates on macOS: `detectSupportsAutoInstall()` in
  `src/main/services/updater.ts` returns false there.
- **What stands in for a signature.** The updater checks the SHA-512 in `latest*.yml`, which comes
  from the same release over HTTPS ([SECURITY.md](../../SECURITY.md), "Release artifacts are
  unsigned"). That catches a damaged download. It does not show who built the file.

The audience is investigators, activists, and researchers, and some of them document people who
have reason to stop them. The documentation now teaches them to pass the one warning that could
alert them to a changed installer. The
[adoption guide](https://docs.birdbrain.cc/docs/adoption-guide) calls unsigned installers the
project's most significant trust gap.

## Ways to sign on Windows

"Runner" means a GitHub-hosted runner. Prices leave out tax. Since 2026-03-01 no public code
signing certificate may last more than 460 days ([CA/Browser Forum][cabf]), so every bought
certificate is renewed about once a year, whatever plan it is sold under.

| Way | Cost per year | Who may buy | Identity check | Where the private key lives | Renewal |
| --- | --- | --- | --- | --- | --- |
| **Artifact Signing** (Microsoft) | About 120 USD, at [about 9.99 USD a month][ms-options] | Individuals in the United States and Canada. Organizations there and in [the EU, the UK, and other listed countries][ms-quick] | No total time is published for an individual. The [1 to 30 business days][ms-quick] stand in the instructions for organizations. Another page says [a few business days][ms-options] for both | [Microsoft's hardware modules][ms-certs]. It is [never handed over][ms-faq] | Certificates [renew daily and last 72 hours][ms-certs]. The identity check expires too, with [reminders from 60 days before][ms-faq]. How long it lasts: not confirmed |
| **SSL.com, individual** (IV) with eSigner | 309 USD: [129 for the certificate][ssl-iv] and [180 for signing][ssl-esigner], paid yearly | A person with [government ID, no business needed][ssl-iv]. Countries: not confirmed | [3 to 5 days][ssl-iv] | SSL.com's cloud signing service | A new certificate at most every 460 days, and the subscription |
| **Certum Open Source**, cloud | [49 EUR][certum-os] | Developers of open source software. The certificate names the person after ["Open Source Developer"][certum-os]. Countries: not confirmed | [1 to 5 days][certum-offer], with [ID, a utility bill, and the project's address][certum-docs] | Certum's cloud, in [certified hardware][certum-os] | [Yearly][certum-offer] |
| **Certum Standard**, cloud | [From 209 EUR][certum-std] | [An individual or a company][certum-offer]. Countries: not confirmed | [1 to 5 days][certum-offer] | Certum's cloud, in [certified hardware][certum-std] | Sold for [1 to 3 years][certum-offer] |
| **DigiCert** OV with KeyLocker | [996 USD][digicert] | Sold as organization validation. Whether a person can buy: not confirmed | Not confirmed | [DigiCert's cloud][digicert] | Yearly subscription |
| **Sectigo** | [From 536.25 USD][sectigo] on a five-year plan | It checks [an organization's legal existence][sectigo] | Not confirmed | [A token it ships, or the buyer's own module][sectigo] | [A new certificate and token each year][sectigo] |
| **SignPath Foundation** | [Free][signpath] | Open source projects that it accepts under [its terms][signpath-terms]. Countries: not confirmed | Not confirmed | [SignPath's hardware module][signpath] | SignPath holds the certificate |
| **Microsoft Store**, as an MSIX package | [Free][ms-options], and [the 19 USD registration fee is waived][ms-store] for individuals | [Nearly 200 markets][ms-store] | [ID and a selfie][ms-store]. Time: not confirmed | Microsoft [signs the package again itself][ms-msix] | None |
| **No signature** (today) | 0 | Anyone | None | No key | None |

Whether a runner can use each way, and what the release workflow would hold:

| Way | On a runner | Secrets the signing job holds |
| --- | --- | --- |
| **Artifact Signing** | Yes. Microsoft lists [GitHub Actions][ms-integrations], and electron-builder [has settings for it][eb-win] | None stored, if the job signs in through [GitHub's OpenID Connect][ms-oidc]. electron-builder's page documents only a [stored client secret][eb-win], so the route without one needs a test |
| **SSL.com** | Yes. It documents [a GitHub Actions integration][ssl-actions] | Four: [account name, password, credential ID, and the one-time-password seed][ssl-actions] |
| **Certum** (both) | Not confirmed. The pages read describe no unattended sign-in | Not confirmed |
| **DigiCert KeyLocker** | Not confirmed | Not confirmed |
| **Sectigo** | Not with the shipped token, which has to be plugged into a machine | None on a runner |
| **SignPath Foundation** | Yes, and open source projects [must build on GitHub-hosted runners][signpath-gh] | One: [an API token that can submit files][signpath-gh]. Each release also needs [a person's approval][signpath-terms] |
| **Microsoft Store** | Not needed for the signature | None for the signature |

In every row the job that holds the secret would be the new `sign` job described in "Where a
signing credential would live".

Five options are left out of the choice:

- **The Microsoft Store with an MSIX package.** It is free and ends the warning, and it is a
  different product to build: Birdbrain ships an NSIS installer and updates itself from GitHub
  releases. It could be a later addition for Windows.
- **An EV certificate.** It costs more, and Microsoft says that it [no longer avoids
  SmartScreen][ms-smartscreen]. electron-builder's page [still says that it does][eb-win]. This
  assessment follows Microsoft, which runs SmartScreen.
- **A self-signed certificate.** SmartScreen treats it [like no signature][ms-smartscreen].
- **GitHub's artifact attestations.** They [link a file to the workflow and commit that built
  it][gh-attest]. They could be added beside a signature. Neither Windows nor macOS documentation
  read here says that the system checks them.
- **The Microsoft Store for an EXE installer.** The Store requires the installer to be
  [signed already][ms-exe], so it saves nothing.

### Recommendation for Windows

**Use Artifact Signing, as an individual.** No long-lived key exists to steal, a release needs no
extra hand work, and it is the lowest price among the ways that put Matt's own name on the file and
are confirmed to work on a runner.

What it costs in return:

- It is closed to an individual outside the United States and Canada.
- It needs a [paid Azure subscription][ms-faq] whose billing account is of the type Individual,
  with a name and address that [match his government ID][ms-quick].
- The legal name and billing address [appear on the certificate profile][ms-quick]. The street
  address and postal code are optional. Azure shows a preview of the certificate's subject, and he
  should read it before he creates the profile.
- Microsoft's pages disagree with each other about organizations. One lists
  [twelve countries and regions][ms-quick] and another [only four][ms-options], and one asks for
  [three years of tax history][ms-msix-sign]. They agree on individuals.
- Windows trusts these certificates through its own platform list. Microsoft no longer includes
  their issuers [in its Trusted Root Program][ms-certs], so tools on other systems may not trust the
  signature.

**If it is closed to him, use SSL.com's individual certificate with eSigner.** The workflow then
holds an account password and a one-time-password seed, which work until someone changes them.

**SignPath Foundation is the free alternative, and not the first choice.** Users would see
[SignPath Foundation as the publisher][signpath-terms], not Birdbrain's maintainer. The foundation
checks the project's reputation first, bars proprietary components, and can revoke a certificate
[retroactively][signpath-terms]. Its terms also bar software that gets around the security of the
system it runs on. If Matt wants this route, he should ask first how SignPath reads that rule for
an app that imports sign-in cookies and drives a browser.

### What a signature does not do on Windows

Microsoft says that a signed file from a new publisher still warns until reputation builds, which
can take [several weeks and hundreds of clean installs][ms-smartscreen]. GitHub counted 10
downloads of the Windows installer of `v1.0.1-beta.27` on 2026-12-29, four weeks after it was
published. At that rate the warning stays for a long time after signing starts.

Signing still helps from the first release:

- The warning [shows the verified publisher's name][ms-smartscreen], so a user can tell the genuine
  installer from a changed one.
- Reputation can [carry over to the next version][ms-smartscreen] when both have the same signer.
  Unsigned versions each start from nothing.

Every Windows signature also needs a timestamp from an RFC 3161 server. An Artifact Signing
certificate lasts 72 hours, and Microsoft calls the timestamp
[critical for a signature to stay valid after that][ms-certs]. Without one, a release stops verifying
within three days. electron-builder's Azure route asks Microsoft's timestamp server by default.

Because the warning stays, the download page must keep its SmartScreen steps after signing starts,
and tell the user which name to expect.

## Ways to sign on macOS

Outside the Mac App Store, Apple requires software signed with a Developer ID to be
[notarized][apple-notary] as well: Apple scans the upload and issues a ticket. This assessment did
not look at the Mac App Store.

| Way | Cost per year | Who may buy | Identity check | Where the private key lives | Renewal | On a runner |
| --- | --- | --- | --- | --- | --- | --- |
| **Membership as an individual** | [99 USD][apple-enroll] | An adult, in [more than 220 countries or regions][apple-included]. A sole proprietor [must use this route][apple-help-enroll] | [Name, phone, address, and sometimes photo ID][apple-id]. Time: not confirmed | A key file that Matt makes. The job reads it from an environment secret | Membership yearly. New certificates are [valid for one year][apple-g2] | Yes, with [electron-builder][eb-notary] |
| **Membership as an organization** | [99 USD][apple-enroll], or free for [some nonprofits][apple-waiver] | A legal entity with a website and a [D-U-N-S number][apple-enroll]. Trade names are refused | The number takes [up to 5 business days, and 2 more to reach Apple][apple-duns]. Apple's own check: not confirmed | The same | The same | Yes |
| **Certificate that Apple keeps** ("cloud-managed") | Included | Members | None further | [Apple][apple-cloud] | [Automatic][apple-cloud] | Not as Birdbrain builds. Apple documents it for [Xcode's archive steps][apple-cloud], and electron-builder does not use them |
| **No signature** (today) | 0 | Anyone | None | No key | None | Yes |

Notarization finishes [within 15 minutes for 98 percent of software][apple-notary-wf].

### Recommendation for macOS

**Join as an individual, make one Developer ID Application certificate, and notarize with an App
Store Connect team key.** The membership costs the same for a company, so the only question is
which name users see.

- **Choose the G2 authority when making the certificate.** Apple's older authority
  [expires on 2027-02-01][apple-g2], and a certificate from it stops working for signing then.
- **Put the renewal in a calendar.** The certificate lasts one year. Apps signed while it was valid
  [keep installing and running][apple-devid] after it expires. New releases stop.
- **Use a team key with the App Manager role.** An individual key
  [cannot notarize][apple-keys]. App Manager is what the README of the installed
  `@electron/notarize` 2.5.0 asks for.

The signing job would hold five secrets: the certificate file and its password (`CSC_LINK`,
`CSC_KEY_PASSWORD`), and the notarization key, its ID, and its issuer (`APPLE_API_KEY`,
`APPLE_API_KEY_ID`, `APPLE_API_ISSUER`). Unlike the Windows route, this key can be copied out of the
job by any code that runs in it.

## Where a signing credential would live

**Today's shape.** In `.github/workflows/release.yml` the build jobs hold no stored secret and only
read access to the repository. They run `pnpm install` and the build, so they run code from the
project's dependencies. One job, `publish`, holds the maintainer's token and runs no project code
outside `.github/scripts/release/`
([ADR-0047](../adr/0047-releases-publish-from-the-source-repository.md)).

**Proposed shape.** Add a `sign` job for each system between `build-app` and `publish`, and a new
environment, here called `release-signing`:

- **Its own environment, not `paid-runs`.** Any job on main that names `paid-runs` can read all of
  its secrets, and `claude.yml`, `dispatch.yml`, and `review-fleet.yml` are among the eight
  workflows that name it.
- **Main only, with Matt as required reviewer.** GitHub [withholds an environment's secrets until a
  reviewer approves][gh-env], and offers this for public repositories on every plan.
- **For Azure, trust that environment and nothing else.** GitHub's token names the environment in
  its subject, as [`repo:<owner>/<repo>:environment:<name>`][gh-oidc]. Only the `sign` job gets
  `id-token: write`.
- **`publish` stays as it is.** It never holds a signing credential.

Four facts about the build make this more than a new step, and each needs work before the first
signed release:

1. **The app has to be signed before the installer is built around it.** A job that signs only the
   finished installer leaves the installed app unsigned. The `sign` job therefore takes the unpacked
   app and works in two steps:
   1. Sign the app itself, in a step of its own. On macOS, also notarize it and attach the ticket.
   2. Run electron-builder with its `prepackaged` option, which builds the installer around that app
      and, on Windows, signs the installer, the uninstaller, and the elevation helper.

   The first step cannot be left to that electron-builder run. With `prepackaged` set, `doPack()` in
   the installed 26.18.0 returns at once, and the app is signed at the end of that function. On
   macOS the notarization goes with it. The result would be a signed installer around an unsigned
   app, with no error. The same early return skips writing `app-update.yml`, which the updater
   reads, so the build job has to put that file in the app. Nobody has tried these steps here.
2. **Signing changes the bytes.** `latest.yml` and the blockmap describe the installer's content, so
   they have to be written after signing, or updates fail their check. The smoke test has to run on
   the signed file for the same reason.
3. **electron-builder does not fail when the notarization is missing.** With `prepackaged` it does
   not notarize the app at all. Without it, `notarizeIfProvided()` in the installed 26.18.0 skips
   the step with only a warning when the credentials are missing. The workflow needs a check of its
   own that fails when a signature or a ticket is absent.
4. **A pull request that changes the workflow waits for Matt**
   ([ADR-0048](../adr/0048-changes-that-reach-release-credentials-need-sign-off.md)), unless it is
   opened from his own account.

**What stays exposed.** A separate job makes the exposed part smaller. It does not remove it:

- The `sign` job still runs electron-builder and its dependencies while it holds the credential, if
  the installer is signed through electron-builder.
- electron-builder's Azure route installs the `TrustedSigning` PowerShell module from the PowerShell
  Gallery during the run. It asks for version 0.5.0 or newer, so the version is not fixed.
- The job signs whatever the build job hands over. A dependency that changes the app during the
  build gets a genuine signature on it.

Measures to test for the first two: install from the frozen lockfile without install scripts, fix
the version of the signing module, and sign outside electron-builder with the system's own tools.
None of them helps with the third.

The alternative is to give the credential to the build jobs. That is less work and ends the rule
that build jobs hold no secret: any dependency whose code runs during the install or the build could
then sign a file as Matt.

## If a key or account leaks

Published releases are immutable (ADR-0047). A signed file cannot be signed again in place, and a
deleted release does not free its tag. The only repair is a new version, plus a pinned advisory for
people who hold the old one.

| Way | Who revokes | What happens to releases already signed |
| --- | --- | --- |
| **Artifact Signing** | Matt, as [owner of the Azure subscription][ms-revoke], in the portal. Microsoft can also [suspend the account][ms-faq] | He picks a date and time inside that certificate's own life. Files signed with it [are invalid from then on][ms-revoke], and it cannot be undone. Code signed [before or after that certificate's day][ms-certs] is not affected |
| **SSL.com** | SSL.com, [on request][ssl-compromise]. It says 24 hours when a breach is shown | Not confirmed |
| **Certum, DigiCert, Sectigo** | The company. Its procedure: not confirmed | Not confirmed |
| **SignPath Foundation** | [SignPath][signpath-terms] | Its terms allow revocation that reaches back in time |
| **Developer ID certificate** | Apple. Matt [cannot do it in his account][apple-revoke] and must write to `product-security@apple.com` | They can [no longer be installed, or started where installed][apple-devid]. A [second Apple page][apple-certs] mentions only installing |
| **Notarization key** | Matt, [in App Store Connect][apple-keys] | Nothing. The key uploads files. It does not sign them |

The order of work after a leak:

1. **Stop new signatures.** Deleting the GitHub secrets protects only the workflow. Someone who
   copied a credential can still use it, so stop it at the service:
   - **Artifact Signing.** Remove the federated trust for the environment, and take the
     [Certificate Profile Signer role][ms-roles] away from the identity that the workflow used.
   - **SSL.com.** Change the account password, and [reset the QR code][ssl-reset] that holds the
     one-time-password seed. SSL.com's page does not say that the old seed stops at once, so ask for
     the certificate to be revoked as well.
   - **Apple, notarization key.** [Revoke it in App Store Connect][apple-key-revoke] at once. That
     stops uploads with it. It does not stop signing.
   - **Apple, Developer ID key.** Nothing Matt can do in his account stops a copied key. It keeps
     signing until Apple revokes the certificate, so write to Apple the same day.
2. **Find what was signed.** Compare the releases with the service's records. For macOS, Apple's
   notary service [keeps a record of what was notarized][apple-notary], and Apple can revoke the
   tickets of single bad versions. That is enough only when the Developer ID key was misused inside
   the workflow and not copied. Revoking the certificate stops every release that it signed.
3. **Revoke.** Artifact Signing [revokes one certificate at a time, by its thumbprint][ms-revoke].
   Certificates renew daily, so bad files signed on several days can need several revocations. Find
   the certificate on each bad file. For each certificate, choose the latest date that still covers
   every bad file it signed, so that good files signed before it stay valid. SSL.com and Apple
   revoke on request.
4. **Release a new version** signed with a new certificate under the same name.
5. **Pin the advisory.** A Mac user whose app no longer starts cannot update from inside it, so the
   advisory has to carry the download link.

The repository has no runbook for this today.

A signature does not protect against a changed workflow. Someone who can change `release.yml` on
main and get a run approved gets a genuine signature on their file. The review rule and the required
reviewer are what guard that.

## What else signing changes

- **macOS updates.** electron-updater needs [a signed app][eb-update] to update on macOS, and the
  [update design](2026-07-07-update-delivery-release-channels-design.md) blocks its phase 3 on
  that. Signing does not switch it on: `detectSupportsAutoInstall()` has to change, and a Mac has to
  prove it. Users of an unsigned build must download the first signed one by hand.
- **Windows updates.** They already work. Once a signed build is installed, its `app-update.yml` can
  hold the publisher's name, and electron-updater then refuses an update signed by anyone else.
  That protects users, and it makes a change of name costly: a release that accepts both names has
  to go out before the switch.
- **Leaving pre-release.** ADR-0008, Decision 3, needs every artifact signed and macOS notarized,
  both checked on a release's actual files. `publish.sh` marks every release a pre-release until
  then. Two points stand in the way. The macOS build is experimental, and `release.yml` publishes
  without its files if it fails. The Linux files are also artifacts. The
  [architecture page](https://docs.birdbrain.cc/docs/architecture), "Near-term assurance and
  operations", plans "documented Linux package signing" as part of signing releases. It calls its
  list recommendations and not committed features, and this assessment found no ruling on whether
  the pre-release rule waits for it.
- **Chrome Web Store** ([#1248](https://github.com/thebristolsound/birdbrain/issues/1248)). The
  listing waits for the same tag. It needs its own developer account and fee, and neither purchase
  here covers it. Use the same public name on all three.
- **Encrypted Persona cookies on macOS**
  ([#88](https://github.com/thebristolsound/birdbrain/issues/88)). Electron's `cookieEncryption`
  setting [needs a signed app to work correctly, and turning it on is one way][electron-fuses].
  Signing removes the blocker. The choice stays with #88.
- **The keychain on macOS.** Electron says that without a consistent signature macOS
  [may ask for keychain permission again at every update][electron-safe]. Signing should end that.
  The step from an unsigned to a signed build changes the signature once, and Birdbrain protects
  the key that signs the Manifest through the same mechanism. Test that step with an existing Case
  before release.
- **The standalone verifier** ([#847](https://github.com/thebristolsound/birdbrain/issues/847)). If
  it ships, it is one more program per system to sign, after its build step changes the file. Apple
  does [not allow a ticket to be attached to a bare program][apple-notary-wf], so it needs a disk
  image or a network check.

## What Matt has to do, in order

Start at least eight weeks before the first non-beta tag. That is a cautious margin and not a
published figure. The longest wait that Microsoft publishes is 30 business days, about six weeks,
and it publishes it for organizations. For an individual it says only to plan for
[a few business days][ms-options].

| Step | What | Lead time |
| --- | --- | --- |
| 1 | Decide which name users see: his legal name, or a company that already exists. The rest of this list assumes his name | None |
| 2 | Check that his government ID and billing address are in the United States or Canada. If not, take SSL.com in step 4 | None |
| 3 | Join the Apple Developer Program as an individual, with two-factor sign-in and his legal name (99 USD) | Not confirmed. Apple says to [contact it][apple-help-enroll] if no confirmation comes within 24 hours of paying |
| 4 | Open a paid Azure subscription with an Individual billing account that matches his ID, create an Artifact Signing account on the Basic tier, and ask for individual identity validation (about 9.99 USD a month) | A few business days by one Microsoft page. Allow up to 30 |
| 5 | Make the Developer ID Application certificate under G2, and the App Store Connect team key. Store both offline as well | Same day, once step 3 is done |
| 6 | Create the `release-signing` environment: main only, himself as required reviewer. Add the secrets himself | Same day |
| 7 | Put three dates in a calendar: the Apple membership, the Apple certificate, and the Azure identity check | Same day |

If Artifact Signing refuses him, or has given no answer 30 business days after step 4, buy the
SSL.com certificate, which takes 3 to 5 days.

Microsoft bills [the full month][ms-faq] from the day the account is created, so an early start
costs about 10 USD a month.

## Proposed follow-on tickets

None of these is filed.

1. **Try the `sign` job on Windows.** Sign the unpacked app in its own step, then build and sign the
   installer around it with `prepackaged`. Sign through OpenID Connect with no stored secret, fix
   the version of the signing module, and write `latest.yml` afterwards. Done when an unpublished
   run produces an installer whose app, uninstaller, and installer are all signed.
2. **Sign and notarize the macOS build.** Sign, notarize, and staple the unpacked app in its own
   step, then build the disk image and the zip around it with `prepackaged`. Hardened runtime,
   entitlements, both processor types, and a smoke test on a Mac runner.
3. **Fail a release with a missing signature.** Check the actual files in `publish`, and treat an
   absent signature, ticket, or file as a failure. On Windows, a signature without a timestamp fails
   too. Check the app inside the installer as well as the installer. Make the macOS files required.
4. **Rule on the Linux files.** Decide whether "every artifact" in ADR-0008, Decision 3, covers the
   AppImage, the `.deb`, and the extension archive, and with what kind of signature. Start from the
   [architecture page](https://docs.birdbrain.cc/docs/architecture)'s plan for documented Linux
   package signing.
5. **Turn on macOS updates**, after two signed versions exist to update between.
6. **Test the step from an unsigned to a signed build** on both systems, with an existing Case, its
   signing key, and a Persona.
7. **Pin the publisher's name for Windows updates**, and write down how to change it.
8. **Write the runbook for a leaked key**, from the section above.
9. **Update the texts that say releases are unsigned:** `SECURITY.md`, the README, the download
   page, the tester guide, the adoption guide, the architecture page, and the release notes in
   `release.yml`. Keep the SmartScreen steps.
10. **Lift the pre-release rule.** Amend ADR-0008 and change `publish.sh`, after ticket 3 has passed
    on a real release.

## How the sources were read

Apple's pages were read directly on 2026-12-29. The cloud session's network refused the other
providers' sites, so their pages were read the same day through the session's web reader. That
reader returns a machine-written summary of a page, not the page, and for many pages it worked from
a stored copy. Treat a figure from it as a lead to check before paying. The older copies:

| Page | Copy dated |
| --- | --- |
| Artifact Signing: price page | 2026-10-27 |
| Artifact Signing: certificates, and revocation | 2026-10-30 and 2026-10-29 |
| Microsoft Store: EXE requirements | 2026-11-15 |
| Azure sign-in from GitHub Actions; GitHub's OpenID Connect reference | 2026-11-21 and 2026-11-26 |
| MSIX signing overview | 2026-11-29 |
| Every other stored copy that carried a date | December 2026 |

The source text of three Artifact Signing pages (the setup instructions, certificates, and
revocation) and of its roles page was also read directly on 2026-12-29, in Microsoft's public
documentation repository on GitHub. It confirms what this document takes from them on processing
time, timestamps, and revocation.

The reader gave no date for the pages of SSL.com, DigiCert, and Sectigo, for Certum's pages, for
Electron's fuses page, or for electron-builder's notarization page.

**Check these at the time of purchase:**

- **The Artifact Signing price.** Microsoft's [price page][ms-price] showed no amounts in the copy
  read. The 9.99 USD comes from Microsoft's page of signing options, and
  [another of its pages][ms-msix-sign] says about 10 USD.
- **The rules for revoking a public certificate.** The section with the deadlines in the CA/Browser
  Forum's requirements could not be read.
- **Each cell marked "not confirmed".** The provider's own pages, as read here, did not answer it.

Statements about electron-builder and electron-updater with no link come from the installed code:
`app-builder-lib` 26.18.0 and `electron-updater` 6.8.11.

[apple-certs]: https://developer.apple.com/support/certificates/
[apple-cloud]: https://developer.apple.com/help/account/certificates/cloud-managed-certificates
[apple-devid]: https://developer.apple.com/help/account/certificates/create-developer-id-certificates/
[apple-duns]: https://developer.apple.com/help/account/membership/D-U-N-S/
[apple-enroll]: https://developer.apple.com/programs/enroll/
[apple-g2]: https://developer.apple.com/help/account/certificates/replace-developer-id-certificates/
[apple-help-enroll]: https://developer.apple.com/help/account/membership/program-enrollment/
[apple-id]: https://developer.apple.com/help/account/membership/identity-verification
[apple-included]: https://developer.apple.com/programs/whats-included/
[apple-key-revoke]: https://developer.apple.com/documentation/appstoreconnectapi/revoking-api-keys
[apple-keys]: https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api
[apple-notary]: https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution
[apple-notary-wf]: https://developer.apple.com/documentation/security/customizing-the-notarization-workflow
[apple-revoke]: https://developer.apple.com/help/account/reference/revoking-privileges
[apple-waiver]: https://developer.apple.com/help/account/membership/fee-waivers
[cabf]: https://cabforum.org/2025/11/17/ballot-csc-31-maximum-validity-reduction
[certum-docs]: https://support.certum.eu/en/code-signing-required-documents/
[certum-offer]: https://www.certum.eu/en/cert_offer_code_signing/
[certum-os]: https://shop.certum.eu/open-source-code-signing-on-simplysign.html
[certum-std]: https://shop.certum.eu/standard-code-signing-in-the-cloud.html
[digicert]: https://digicert.com/signing/compare-code-signing-certificates
[eb-notary]: https://www.electron.build/v26/docs/features/code-signing/notarization/
[eb-update]: https://www.electron.build/v26/docs/features/auto-update
[eb-win]: https://www.electron.build/v26/docs/features/code-signing/code-signing-win/
[electron-fuses]: https://www.electronjs.org/docs/latest/tutorial/fuses
[electron-safe]: https://www.electronjs.org/docs/latest/api/safe-storage
[gh-attest]: https://docs.github.com/en/actions/concepts/security/artifact-attestations
[gh-env]: https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments
[gh-oidc]: https://docs.github.com/en/actions/reference/openid-connect-reference
[ms-certs]: https://learn.microsoft.com/en-us/azure/artifact-signing/concept-certificate-management
[ms-exe]: https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msi/app-package-requirements
[ms-faq]: https://learn.microsoft.com/en-us/azure/artifact-signing/faq
[ms-integrations]: https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-signing-integrations
[ms-msix]: https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements
[ms-msix-sign]: https://learn.microsoft.com/en-us/windows/msix/package/signing-package-overview
[ms-oidc]: https://learn.microsoft.com/en-us/azure/developer/github/connect-from-azure-openid-connect
[ms-options]: https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options
[ms-price]: https://azure.microsoft.com/en-us/pricing/details/artifact-signing/
[ms-quick]: https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart
[ms-revoke]: https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-cert-revocation
[ms-roles]: https://learn.microsoft.com/en-us/azure/artifact-signing/tutorial-assign-roles
[ms-smartscreen]: https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation
[ms-store]: https://learn.microsoft.com/en-us/windows/apps/publish/whats-new-individual-developer
[sectigo]: https://www.sectigo.com/code-signing
[signpath]: https://signpath.org/
[signpath-gh]: https://docs.signpath.io/trusted-build-systems/github
[signpath-terms]: https://signpath.org/terms
[ssl-actions]: https://ssl.com/how-to/cloud-code-signing-integration-with-github-actions
[ssl-compromise]: https://www.ssl.com/faqs/compromised-private-keys/
[ssl-esigner]: https://ssl.com/guide/esigner-pricing-for-code-signing/
[ssl-iv]: https://ssl.com/products/software-integrity/code-signing/iv/
[ssl-reset]: https://www.ssl.com/how-to/view-reset-esigner-qr-code-reset-pin/
