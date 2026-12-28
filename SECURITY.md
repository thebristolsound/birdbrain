# Security Policy

## Supported versions

Birdbrain is beta software. Only the [latest release](https://github.com/thebristolsound/birdbrain/releases/latest) is supported; older versions do not receive fixes.

## Reporting a vulnerability

Please do not report exploitable vulnerabilities in public issues.

- **Preferred:** GitHub private vulnerability reporting — the **Security** tab → **Report a vulnerability**.
- **Fallback:** email `mattddonovan@proton.me`.

This is a solo-maintained project; reports are handled on a best-effort basis, usually within a week. Non-sensitive hardening suggestions are welcome as ordinary issues.

## Scope and threat model

The forensic guarantees (hash chain, manifest signatures, RFC 3161 trusted timestamps) are specified in the [threat model](website/content/docs/threat-model.mdx), including what they deliberately do **not** defend against. Read it before reporting a finding about capture integrity — several apparent gaps are documented design limits.

Out of scope:

- An operator forging their own evidence. The manifest signing key lives on the operator's machine; a determined operator can mint an internally consistent chain. The external RFC 3161 timestamp is the anchor that constrains this — see the threat model.
- Attacks that require running code as the Birdbrain user on the same machine.
- Denial of service against the loopback capture server.

## Security architecture

- **Capture traffic never leaves the machine.** The capture server binds `127.0.0.1:19845` only, rejects requests whose `Host` header is not a loopback address (DNS-rebinding guard), and refuses requests from any browser extension but Birdbrain's own, whose ID a public key in its manifest fixes. Every request needs a token, reads included, apart from the three requests that pair a browser and the status answer that Known limitations describes.
- **Renderer isolation.** The renderer runs with the Chromium sandbox and context isolation; Node integration is disabled. All renderer↔main communication goes through a typed `contextBridge` API — no raw `ipcRenderer` is exposed, and no IPC channel accepts arbitrary filesystem paths or shell commands from the renderer.
- **Secrets at rest.** The manifest signing key is encrypted with Electron `safeStorage` (DPAPI / Keychain / kwallet–libsecret). Where the OS provides no credential store (some headless or minimal Linux setups), it falls back to a plaintext file in the user-data directory — see Known limitations.
- **Extension.** The companion extension requests broad host permissions (`http://*/*`, `https://*/*`) because capture must work on arbitrary pages. It sends captures only to the loopback server, and its background handlers reject messages from other extensions.
- **The debugger permission.** The extension also asks for Chrome's `debugger` permission, whose install warning reads "Access the page debugger backend". Birdbrain uses it to read a tab's address and title over a relay session: the extension attaches Chrome's debugger to one tab, runs the commands the app sends, and detaches. Chrome answers with the tab's whole back and forward history, which crosses the relay, and the app keeps only the current page's address and title. Nothing in the app or the extension starts a session yet, apart from a function in the service worker's console, and a session stores nothing. The extension holds every command to a fixed list of four commands and one script, whatever the app asks for. No listed command returns a cookie, navigates, types or clicks, and the script runs only in an isolated world that the session made, unless the tab has moved to another page since. Chrome can then give that world's number to the new page's own scripts, which can choose what the script returns. Chrome shows a bar across its windows while the debugger is attached, and either button on that bar ends the session.
- **Pairing.** The extension and the app pair once for each browser profile. The app shows an eight-digit code in **Settings -> Browser extension**, and the Operator types it into the extension's options page. The code works once, for ten minutes, and five wrong codes end it. Both sides derive a secret from a key exchange that the code confirms, so neither the code nor the secret is ever sent. The app keeps its copy in `companion-pairings.json` in the user-data directory, readable only by the Birdbrain user, and keeps a file it could not read beside the new one instead of writing over it. The extension keeps its copy in its own browser storage. Each side then proves that it holds the secret, and the two derive a token for that session. Until the app has proved itself, the extension sends it no capture and no token, and does not take it for the paired app whatever it answers. The extension does speak first: to pair, it sends a public key, a random number, the browser's name and a proof made with the code; to open a session, it sends the pairing's ID, a random number and a proof made with the secret. With no session open, it still sends a status check with no token, which carries the extension's version. Removing a browser in Settings ends its access at once.

## Network egress

The complete list of outbound connections Birdbrain can make:

1. **RFC 3161 timestamp authority** (default `http://timestamp.digicert.com`, configurable in Settings) — sends content hashes only, never captured content. Timestamp tokens are CMS-signed by the TSA, so their validity does not depend on the transport.
2. **The captured site itself** — after each HTTPS capture, a follow-up TLS connection to the captured origin records its current certificate chain as corroborating evidence. Your machine contacts the target a second time, outside the browser.
3. **Wayback Machine** (`web.archive.org`) — sends the capture's URL, only when you explicitly use the Wayback lookup/pin feature.
4. **Consent-banner filter lists** (`secure.fanboy.co.nz`, `ublockorigin.github.io`) — public cookie-banner filter lists, downloaded before a background recapture.
5. **GitHub releases** — update checks and downloads.
6. **Shared Case sync**, only after you share a Case, create an invite, join a Case or sync one. The app starts no connection for it before then. Once this installation holds a Shared Case, every launch starts sync: it pulls from each teammate every minute and listens for teammates until you quit. While it runs, Birdbrain holds an encrypted QUIC connection to a relay (n0's public relays by default, or a relay you host), connects directly to each teammate's machine, listens for incoming connections from anyone who holds an invite's ticket (the sync session then refuses anyone the Case's roster does not name), and sends port-mapping requests (UPnP, PCP, NAT-PMP) to your local router. It also probes the relays: QUIC address discovery, and an HTTPS latency check to each relay. Sync carries the Case's signed entries, files and rows, and never contacts a target site. The invite string carries no network address: of the connection details it names only the relay and the node identity.
7. **A browser you launch from Birdbrain** (Chrome, Edge, Brave or Chromium, started from a Case with **Launch browser**). It loads the pages you open in it, and it makes the browser's own background connections, which Birdbrain does not turn off: on a blank tab, a Chrome for Testing build reached `accounts.google.com`, `clients2.google.com` and other Google hosts within seconds of starting. While the Egress is Direct, all of this traffic, Google's included, leaves from your own connection.

Shared Case sync does not follow the Egress setting: the transport can use neither a proxy nor Tor, so it runs from your own network path while the Egress is a proxy or Tor. The relay sees your IP address. A teammate sees your public IP address and, through connection setup, every interface address on your machine, including private, VPN and other tunnel addresses. A system VPN hides your public address from both, but your machine still lists its interface addresses to teammates.

The launched browser follows the Egress setting and fails closed. While the Egress is a proxy or Tor, Birdbrain starts the browser with that proxy and no direct fallback, and with WebRTC limited to traffic through the proxy. Birdbrain refuses to start the browser when the proxy accepts no connection. It closes the browser during the launch when a WebRTC check on the first tab finds an address outside the proxy, and closes it and ends the Capture Session when a page's response comes from any address but the proxy's, or when a tab stays open whose responses Birdbrain could not watch because its setup failed. Chromium's built-in bypass rules send requests for `localhost` and link-local addresses around the proxy, so those stay on the machine or its local network. By default Birdbrain controls the browser through a pipe it holds from the moment it starts it, so no other program can connect to the browser and drive it. For a site that refuses to sign in over the pipe, the Operator can opt in to port mode for one Capture Session at its first launch. In port mode Birdbrain starts the browser with a fixed remote-debugging port on the loopback address, and any program on the computer, under any user account, can connect to that port, take over the browser and read its cookies, including those of every account already signed in on a Persona's profile, not only the accounts signed in to during the Capture Session. Before it sends any other command, Birdbrain asks the program answering on the port for its browser process number and closes the browser when that number is not the process it started. The check catches another browser already on the port. It does not stop a program that answers with the expected number, because the number comes from the listener's own answer. Each Capture taken in port mode states the connection in its signed Manifest Entry and its Transaction Record.

Birdbrain has no telemetry, no account, and no other network activity. Captured evidence leaves the machine only when you export it. Note that items 2–4 disclose the captured or looked-up URL (or your interest in it) to a third party or to the target itself; if you investigate through a VPN or Tor, route the whole machine so these requests do not take your bare network path.

## Dependency advisories and distribution

Birdbrain is **not published to any npm registry**. Releases are desktop installers built by `.github/workflows/release.yml`. Two guards, with different reach:

- **`"private": true`** is the one that stops a real publish. npm raises `EPRIVATE` inside `libnpmpublish` before uploading anything. Note this is after the credential check, so an unauthenticated attempt fails on auth first.
- **A `prepublishOnly` hook** (`scripts/no-registry-publish.mjs`) makes the guard visible in a rehearsal: `npm publish --dry-run` never reaches the `EPRIVATE` check and otherwise reports success. The hook is a lifecycle script, so `npm publish --ignore-scripts` skips it — that bypasses only the rehearsal, not `private` itself.

`.github/workflows/security.yml` audits the app's dependency tree on pushes to `main` and on pull requests targeting `main`. Any **high** or **critical** advisory fails the build.

Most findings are cleared outright by a version override in `pnpm-workspace.yaml`; that is always the first choice, because it removes the vulnerable code rather than recording a decision about it. What an override cannot fix carries an entry in [`audit-exceptions.json`](audit-exceptions.json), which records the advisory, the package and tree it affects, why it is accepted (which shipped or reachable path it does *not* have), and an expiry date after which the build fails again until the call is re-made. Expiries are capped at 180 days and warn 21 days ahead. A failed audit (unreachable registry, for instance) fails the job rather than reading as a clean tree. Run the same check locally with `pnpm audit:check`.

## Known limitations

Pre-declared so they are not rediscovered as findings:

- **Release artifacts are unsigned.** Birdbrain currently has no Authenticode signing or macOS notarization. Update integrity relies on electron-updater's SHA-512 hashes in the `latest*.yml` metadata served from GitHub releases over HTTPS. Expect OS installer warnings.
- **Renderer CSP allows `'unsafe-inline'` for styles.** The shipped app allows it in `style-src` only; `script-src` allows it only on the development server, where Vite's tooling needs inline scripts. The style allowance is mitigated by sandboxing, context isolation, and the loopback-only `connect-src`.
- **`safeStorage` plaintext fallback.** On systems without an OS credential store, the signing key is stored unencrypted in the user-data directory.
- **An unpaired program can tell that Birdbrain is running.** `/api/status` answers any local program with three facts: that the app is running, the protocol number it speaks, and its light or dark theme. Case names, Selector patterns and every other answer need a token.
- **The fixed extension ID is not a barrier by itself.** A local program can send any `Origin` header, and an installed extension with broad permissions can rewrite its own. The ID check refuses ordinary requests from other extensions. Pairing is what keeps other extensions and other user accounts out.
- **Nothing on the loopback connection is encrypted, and only relay messages are signed one by one.** Each relay message and each answer carries a proof made with the pairing's secret, over its text, its place in the session and the side that sent it. For every other request, a capture included, each side proves itself when a session opens. If Birdbrain then quits and another program takes port 19845, that program can receive the session's token and the next capture the extension sends. The token is of no use to a restarted Birdbrain, which keeps session tokens in memory only.
- **A program that holds port 19845 during pairing receives a proof made with the code.** It can search for the code from that proof during the ten seconds the extension waits, and can go on searching until the Operator next enters the same code. A slow key derivation makes each guess expensive. A program that finds the code in time is taken for the app, and the extension sends it captures.
- **Code running as the Birdbrain user is not kept out.** It can read the app's own token, which is new at each launch, and the pairing secrets from the user-data directory. Defending against it is out of scope (see above).
