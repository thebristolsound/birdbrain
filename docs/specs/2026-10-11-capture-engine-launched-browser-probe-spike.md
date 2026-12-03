# Capture engine stage-2 probe: launched Chromium browsers on Linux and Windows

**Date:** 2026-10-11, updated 2026-11-05

**Status:** A measurement, not a decision. Complete for Chrome 150 and Chrome for Testing 149 on
one Linux host. Chromium 154 was measured on a second Linux host on 2026-11-03, for every entry but
P17 and P16's host-as-is session, which did not run there. On Chromium 154, P3 has a check that
detects `Runtime.enable` and passed its control; on the first host's two builds, P3's only check
failed its control. Neither Linux host has Edge or regular Brave. On Windows 11 Pro 25H2, a
maintainer run on 2026-11-03 found that the pipe works on Chrome, Edge and Brave 156, with no TCP
listener and no `DevToolsActivePort` file (P7). On 2026-11-05 that Windows host measured every
other entry it could for those three browsers ([Windows host](#windows-host)); P13 and P17, and the
parts of P8 and P18 that send key presses, did not run there. No macOS row is measured. On
2026-11-05 the maintainer ruled that clicked Captures do not wait for a macOS run, and that
Birdbrain does not offer the launched browser on macOS until a macOS run and the reference tests
pass there (ruling 2 in [`docs/plans/2026-10-31-capture-engine-stage-2.md`](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-31-capture-engine-stage-2.md)).

Answers the P questions of the
[stage-2 design spec](2026-10-10-capture-engine-launched-browser-design.md) (Open questions, line
1422) by launching the browsers it measured on each host, the way the design launches them,
against fixture pages on loopback. Issue #1828 asked for it as step 1 of the stage-2 split, and
every line number cited as "spec" points into that design spec as it stood when this report was
added (#1842).

## Method

A throwaway script, reproduced under [The probe](#the-probe), launched a browser on a new browser
profile, drove it over `--remote-debugging-pipe` with a CDP client of its own, and served every
page itself. Each configuration ran once per browser, in one batch on 2026-10-11, from a scratch
copy of the script outside the repository; P12's configurations ran a second time, and P12 says
why. Runs made while the script was written are not counted. The Chromium rows come from reruns on
a [second host](#second-host), where `page-reads` (P3) ran five times, `pipe` three times, and every
other configuration once, apart from `shortcut` and P16's host-as-is runs, which did not run.

**Host.** The first host, which measured every row not marked otherwise: Ubuntu 24.04.4 LTS under
WSL2, kernel `6.18.33.2-microsoft-standard-WSL2`, x86-64, 4 CPUs. No desktop session ran:
`DISPLAY`, `WAYLAND_DISPLAY`, `XDG_SESSION_TYPE`, and `XDG_CURRENT_DESKTOP` were unset. A D-Bus
session bus ran with `gnome-keyring-daemon`, whose login keyring was locked.

**Display.** Every browser ran under `xvfb-run --auto-servernum`, which starts Xvfb 21.1.12 with a
1280 × 1024 × 24 screen and no window manager. The script read the whole screen with Pillow 12.3.0
(`ImageGrab`) and sent key presses and clicks through the X Test extension (`libXtst`, called from
Python 3.12 through `ctypes`).

**Script runtime.** Electron 44.5.1's Node 24.21.0 under `ELECTRON_RUN_AS_NODE=1`, as in the
spec's appendix. Five configurations need Electron's main process (Chromium 152.0.7977.130) and
ran there with Electron's `--no-sandbox` switch, as the stage-1 probe did: `bodies` (P12),
`safestorage` (P16), `shortcut` (P17), `electron-ws` (P23), and `electron-mhtml` (P24). That
switch applies to Electron, not to the launched browser.

**Browsers.**

| Product | `Browser.getVersion` product | Executable | Installed as |
| --- | --- | --- | --- |
| Google Chrome | `Chrome/150.0.7871.181` | `/usr/bin/google-chrome`, a link to the wrapper script `/opt/google/chrome/google-chrome`, which starts `/opt/google/chrome/chrome` | Distribution package `google-chrome-stable` `150.0.7871.181-1` |
| Chrome for Testing | `Chrome/149.0.7827.55` | `~/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome`, whose `--version` prints `Google Chrome for Testing 149.0.7827.55` | Vendor archive, downloaded before this work by Playwright 1.63.0 |
| Microsoft Edge | Not measured on this host | None found (P20) | Not installed |
| Brave | Not measured on this host | None found (P20) | Not installed |
| Chromium, first host | Not measured on this host | None found (P20) | Not installed as a package, a Snap, or a Flatpak |
| Chromium, second host | `Chrome/154.0.8037.97` | `/usr/bin/chromium`, Arch's launcher, which starts `/usr/lib/chromium/chromium` ([Second host](#second-host)) | Distribution package `chromium` `154.0.8037.97-1` |
| Google Chrome, Windows host | `Chrome/156.0.8078.80` | `C:\Program Files\Google\Chrome\Application\chrome.exe` | Per-machine installer, under `Program Files` |
| Microsoft Edge, Windows host | `Edg/156.0.4314.58` | `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` | Per-machine installer, under `Program Files (x86)` |
| Brave, Windows host | `Chrome/156.0.8078.80`; the file version of `brave.exe` is 156.1.98.63 | `C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe` | Per-machine installer, under `Program Files` |

Chrome for Testing is not one of the four products. It is the kind of build that decision D23 pins
for the CI suite, so each entry gives it a row of its own.

**Rows not measured.** Edge, Brave, and Chromium are not installed on the first host, and its run
installed nothing: no system package and no downloaded archive. The record holds no attempt to
install them, through the package manager or as an unbranded Chromium archive, so whether this host
could have installed them is not known. The macOS rows are not measured because both hosts run
Linux; the Windows rows come from a third, Windows host ([Windows host](#windows-host)). The probe
launched nothing on the Windows side of this WSL2 machine: from WSL2 a Windows
browser starts through interop, so a reading would not show how the pipe behaves when Birdbrain
itself runs on Windows.

**Launch.** The design's argument list (spec, lines 310-318): `--user-data-dir=<new temporary
directory>`, `--remote-debugging-pipe`, `--no-first-run`, `--no-default-browser-check`,
`--disable-sync`, and `about:blank`. Outside the P13 runs, the script also passed
`--proxy-server=socks5://127.0.0.1:<port>`, pointing at its own SOCKS5 fixture, which logs each
destination and refuses any outside loopback. The browser's own traffic stopped there instead of
reaching the internet. Fixture pages on `127.0.0.1` and `127.0.0.2` bypassed the proxy under
Chromium's implicit loopback bypass (spec, lines 837-841). Across the batch, the fixture refused
connections to these hosts, on port 443 and, where named, port 80: `accounts.google.com`,
`android.clients.google.com`, `clients2.google.com` (80 too), `clientservices.googleapis.com`,
`content-autofill.googleapis.com`, `optimizationguide-pa.googleapis.com`,
`passwordsleakcheck-pa.googleapis.com`, `redirector.gvt1.com`, `safebrowsing.googleapis.com`,
`safebrowsingohttpgateway.googleapis.com`, `update.googleapis.com` (80 too), and `www.google.com`.

**Attach.** As steps 1 and 2 of the spec's
[Attach before request](2026-10-10-capture-engine-launched-browser-design.md#attach-before-request)
describe: `Target.setDiscoverTargets`, then `Target.setAutoAttach` with `autoAttach`,
`waitForDebuggerOnStart`, and `flatten` on the browser connection, with no explicit attach. For each
page, iframe, worker, shared worker, and service worker target whose URL does not start with
`devtools:`, `chrome:`, `chrome-extension:`, or `chrome-untrusted:`, the script sent
`Network.enable` with `maxTotalBufferSize` 50,000,000 and `maxResourceBufferSize` 10,000,000 (the
stage-1 probe's values; the first slice's budget is still open), `Network.setCacheDisabled`
(decision D6), `Target.setAutoAttach` on page and iframe sessions, and
`Runtime.runIfWaitingForDebugger`. It sends them in one of two orders. *Awaited* waits for each
answer before the next command and resumes last, which is the design's order. *Pipelined* sends all
of them at once and then waits for every answer. P4 found that the awaited order stalls some new
tabs, so every configuration except P4's `newtabs` used the pipelined order
(`--probe-resume=pipeline`). The pipelined path always disables the cache and never sends
`Network.configureDurableMessages`; the configurations that vary those two settings apply them to
the first tab, which is not paused and takes the awaited path.

**Fixtures.** The script runs two HTTP/1.1 servers, one on `127.0.0.1` (site A) and one on
`127.0.0.2` (site B), so a navigation from A to B crosses sites. It also runs a SOCKS5 and an HTTP
proxy fixture that forward to loopback only, and, for P13, a DNS listener. Every page, cookie, and
sign-in value is invented. The only host names outside loopback are the browser's own (above and in
P13) and the invented `*.egress-probe.test` names of P13's page.

**Other tools.** pypdf 6.17.0 parsed the PDFs. The `node:sqlite` module of Electron's Node read
copies of the cookie database.

### Second host

The Chromium rows were measured on 2026-11-03 on a second machine, with the script printed under
[The probe](#the-probe) and the commands listed there.

**Host.** Omarchy 4.0.6, built on Arch Linux, kernel `7.2.8-9-omarchy`, x86-64, 18 CPUs, not
virtualized (`systemd-detect-virt` printed `none`). A Hyprland session ran on the machine's own
display, and the probe did not use it.

**Display and session.** Every probe run but P13's DNS listener, which opens no window, unset
`WAYLAND_DISPLAY`, `XDG_SESSION_TYPE`, and `ELECTRON_OZONE_PLATFORM_HINT`. The session's Wayland
socket was `wayland-1`, and the runtime directory held no `wayland-0` for a client's default to
reach. Each launching run ran under `xvfb-run --auto-servernum -s '-screen 0 1280x1024x24'`, with
Xvfb from `xorg-server-xvfb` 21.1.25-2. Arch's `xvfb-run` defaults to a 640 × 480 screen, so the
`-s` argument sets the first host's size. Each launching run also ran inside `dbus-run-session` with
the probe's `bus.conf`, so the browser saw a private session bus with no service activation, not the
desktop session's bus.

**Script runtime.** Electron 45.1.0's Node 24.22.1 under `ELECTRON_RUN_AS_NODE=1`. Electron
45.1.0's own Chromium is 156.0.8078.49. The configurations that need Electron's main process ran
there with `--no-sandbox`, as on the first host.

**Other tools.** In every run after the P3 runs, the script's `python3` was Python 3.11.17 from an
environment already on the host that held Pillow 12.3.0 and pypdf 6.16.2; the reruns installed
nothing. The two earlier `pipe` runs had no Pillow, so their screenshots failed, and P19 reads a
third `pipe` run.

**Chromium.** Arch's `chromium` package, `154.0.8037.97-1`. `/usr/bin/chromium` is a launcher, not
the browser. Its `--help` prints "Chromium launcher v8" and names the two files it reads switches
from: `/etc/chromium-flags.conf`, absent on this host, and `$XDG_CONFIG_HOME/chromium-flags.conf`.
On this host the second file holds six lines: two switches that select Wayland,
`--password-store=gnome-libsecret`, an enabled feature, `--no-default-browser-check`, and
`--load-extension` with three unpacked extensions. Every Chromium run but the control below set
`XDG_CONFIG_HOME` to a scratch directory with no `chromium-flags.conf`, under which `--help`
detected no switches. The browser still wrote there: after the runs, both scratch directories held
a `chromium/Crash Reports` directory, outside the `--user-data-dir` the probe passed. Electron's
main-process runs kept their own user data in the same directory, under `Electron/`, where the
`electron-mhtml` run left a 451,982-byte spell-check dictionary, `en-US-10-2.bdic`. Electron's own
files hold no `.bdic`, and where that run's window got it was not checked. In the
`pipe` run the browser process's executable (`/proc/<pid>/exe`) was `/usr/lib/chromium/chromium`,
and its command line held the probe's arguments and nothing else. A control run of `pipe` with a
flags file holding one invented switch put that switch on the browser's command line, ahead of the
probe's arguments.

**Policies.** `/etc/chromium/policies/managed` holds two files from Omarchy's setup scripts: one
sets `BrowserThemeColor` and `BrowserColorScheme`, the other sets `DefaultBrowserSettingEnabled` to
`false`. Whether the launched browser applied them was not checked; its screenshots show a dark blue
toolbar, which this probe did not trace to the theme policy or to anything else.

**The browser's own traffic.** In the three `pipe` runs the proxy fixture refused Chromium's
connections to `accounts.google.com`, `android.clients.google.com`, `clients2.google.com` (port
80), `update.googleapis.com`, and `www.google.com`, each on port 443 unless named. Each of the five
`page-reads` runs saw the same hosts and `optimizationguide-pa.googleapis.com` on port 443. Across
every second-host run behind the fixture, it also refused `content-autofill.googleapis.com` and
`passwordsleakcheck-pa.googleapis.com` in the two `prefs` runs, and `safebrowsing.googleapis.com`
and `update.googleapis.com` on port 80 in the awaited `newtabs` run. P13 lists what its runs saw.

**Rows not measured on the second host.** Google Chrome, Edge, and regular Brave are not installed
there (P20). Chrome for Testing 149 is not either; Playwright's cache holds a different build,
`chromium-1243`, which no run launched. Brave Origin is installed as `brave-origin-bin`
`1:1.97.59-1` at `/usr/bin/brave-origin`. No run launched it, and whether a Brave Origin reading
would count for the Brave rows is not decided. Neither `snap` nor `flatpak` is installed. The
reruns installed no browser. They did not run `shortcut` (P17), which sends key presses, or P16's
host-as-is runs, in which the browser and Electron would use the desktop session's bus and could
reach the Operator's own login keyring.

### Windows host

The Windows rows were measured on 2026-11-05 on the machine that ran P7's Windows rows on
2026-11-03, by an agent session working in a Windows checkout of this repository. P7's own Windows
rows are still the maintainer's run of 2026-11-03.

**Host.** Windows 11 Pro, version 25H2, build 26200.9711, x86-64, not under WSL2. The browsers ran
on the machine's own desktop, where the maintainer's other windows were open.

**Browsers.** Google Chrome 156.0.8078.80, Microsoft Edge 156.0.4314.58, and Brave 156.1.98.63,
which reports the product `Chrome/156.0.8078.80`, each a per-machine install at the path in the
Browsers table. Chromium is not installed. No `Policies` key names Chrome, Brave, or Chromium,
and Edge's policies name nothing about debugging (P7).

**Script runtime.** Electron 45.2.1's Node 24.22.1 under `ELECTRON_RUN_AS_NODE=1`; Electron
45.2.1's own Chromium is 156.0.8078.75. The configurations that need Electron's main process ran
there with `--no-sandbox`, as on the other hosts. Windows PowerShell 5.1 read the process list
(`Win32_Process`) and the listening sockets (`Get-NetTCPConnection`) for the script, as the P7
runbook did. Python 3.14.3 with Pillow 12.2.0 read the screenshots; `pypdf` is not installed, so P1
reports a count of objects in the PDF file instead of a parse.

**The script.** The probe printed under [The probe](#the-probe), changed by the port script printed
there: the three Windows executables in `EXES`; processes and listeners from Windows in place of
`/proc`; a screenshot of the browser's largest visible window, brought to the front first, in
place of the X display; no key press or click sent through the operating system; and Windows rows
for `discover`. The batch ran each configuration once per browser, as printed there. Each of its 97
runs exited 0.

**Compatibility layer.** The agent's shell inherited `__COMPAT_LAYER=DetectorsAppHealth` from the
program that started it. With that variable set, `msedge.exe` started a second `msedge.exe` with
`--edge-skip-compat-layer-relaunch` and exited with code 0 within about 20 ms, and the second
process did not answer on the pipe. The batch cleared the variable before each run. With it
cleared, or with `--edge-skip-compat-layer-relaunch` added, Edge answered over the pipe. Chrome and
Brave answered with or without it.

**The browser's own traffic.** Across the batch, the proxy fixture refused Chrome's connections to
`accounts.google.com`, `clients2.google.com` (port 80 too), `clientservices.googleapis.com`,
`update.googleapis.com` (port 80 too), `www.google.com`, and `www.gstatic.com`; Edge's to
`arc.msn.com`, `clients2.google.com`, `config.edge.skype.com`, `edge.microsoft.com` (port 80 too),
and `www.bing.com`; and Brave's to `clients2.google.com`, `go-updater.brave.com`,
`usage-ping.brave.com`, and `variations.brave.com`, each on port 443 unless named. P15 lists what
its runs saw.

**Rows not measured on the Windows host.** P13's runs need a loopback-only network namespace and a
DNS listener inside it, which the port does not reproduce on Windows. P17, the `chrome://restart`
half of P8, and the F12 half of P18 send key presses into the desktop, which this run did not do.
P16's GNOME setups are Linux sessions. Chromium is not installed.

## Results

Each entry gives the measured answer, then a row for each product on each platform. Chrome for
Testing 149 has a row of its own.

### P1: PDF in a windowed browser

**`Page.printToPDF` returned a PDF from a tab in a visible window on every browser measured.** The
fixture page printed to 16,903 bytes that pypdf read as seven Letter-size pages, with the page's
heading and text on page 1 and one image object. As in the stage-1 probe, the page received
`beforeprint` and `afterprint`, its print media query changed, and the print-only image was
requested during the print.

On the second host, Chromium 154 printed the page to 17,017 bytes, which pypdf read the same way.
The page received the same events, and the fixture served the print-only image and the lazy image
during the print.

On the Windows host, Chrome, Edge, and Brave 156 each printed the fixture page, to 36,292 bytes
on Chrome and Brave and 36,306 on Edge. That host has no `pypdf`, so the script counted objects in
the raw file instead of parsing it: seven page objects, a first media box of 612 × 792 points
(Letter), and two image objects in the whole file. It read no text. On all three, the page received
`beforeprint` and `afterprint`, its print media query changed, and the fixture served the lazy image
and the print-only image during the print.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | `Page.printToPDF` returns data in a windowed tab |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | Same as Chrome 150 |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | `Page.printToPDF` returns data in a windowed tab |
| Edge 156, Windows (Windows host) | Same as Chrome 156 |
| Brave 156, Windows (Windows host) | Same as Chrome 156 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P2: Screenshots

**`captureBeyondViewport` leaves the window where it is, and the page sees a resize.** On the tab
in front, `Page.getLayoutMetrics` and `Page.captureScreenshot` with `captureBeyondViewport` and a
clip of the whole content returned a 1,035 × 5,372 image, the content width without the 15-pixel
scrollbar. `Browser.getWindowForTarget` gave the same window bounds before and after, and the
page's `innerWidth` and `innerHeight` read the same before and after. During the capture the page
recorded two `resize` events, two `visualViewport` resize events, and two `ResizeObserver`
callbacks on the root element. It recorded no scroll, focus, visibility, or intersection change.

**A tab that is not in front can be captured.** With another tab in front, the first tab's
`visibilityState` was `hidden`. `Page.captureScreenshot` on it returned the page's content twice,
first without `captureBeyondViewport`, then with it. The script timed both from the start of the
first: the first ended after 18 ms on Chrome and 24 ms on Chrome for Testing, the second after 107
ms and 116 ms. The page stayed `hidden` and recorded no further `visibilitychange`. Between the
read after the front capture and the read after both background captures, the page recorded one
more `resize` and one more `visualViewport` resize; the other tab opened in that interval too, so
the script does not show which step caused them. On Chrome for Testing with
`--disable-field-trial-config` (the P24 run), the first background capture took 2,265 ms, in one
run.

Chrome for Testing shows an infobar (P19), so its viewport was 1,050 × 861 where Chrome's was 1,050
× 917.

**On Chromium 154, a tab behind another was captured without `captureBeyondViewport` and not with
it.** In front, Chromium gave the same results as Chrome: a 1,035 × 5,372 image, the same window
bounds, `innerWidth`, and `innerHeight` before and after, a 1,050 × 917 viewport, two `resize`
events, two `visualViewport` resize events, two `ResizeObserver` callbacks, and no other change.
Behind another tab, the page read `hidden`. The capture without `captureBeyondViewport` returned the
page's content after 2,267 ms. The capture with it did not answer within the script's 15-second
limit, and the script recorded it as a timeout. The page then held one more `resize` and
`visualViewport` resize than after the front capture, as on Chrome.

On the Windows host, the tab in front gave Chrome 150's answers on all three browsers: the window
bounds, `innerWidth`, and `innerHeight` read the same before and after, and the page recorded two
`resize` events, two `visualViewport` resize events, and two `ResizeObserver` callbacks during the
capture (on Brave, one of each). The content measured 1,416 × 5,374 CSS pixels on Chrome and Brave
and 1,406 × 5,374 on Edge, and each image was about 1.18 times larger in each dimension, for example
1,671 × 6,341 on Chrome. The script did not record the device pixel ratio, so it does not show
where that factor comes from. Brave's viewport was 1,431 × 1,019, 50 pixels shorter than Chrome's
1,431 × 1,069, because of the infobar in P19.

Behind another tab, the page read `hidden` on every browser. On Chrome and Edge, the capture
without `captureBeyondViewport` returned the page after 2,221 ms and 2,234 ms, and the capture with
it did not answer within the 15-second limit, as on Chromium 154. On Brave both captures returned:
the first after 250 ms and the second 2,376 ms after the first began.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | Window does not move; the page sees `resize`, `visualViewport` resize, and `ResizeObserver` events; a tab behind another can be captured |
| Chrome for Testing 149, Linux | Same as Chrome 150, with a viewport 56 pixels shorter; with `--disable-field-trial-config`, the first background capture took 2,265 ms |
| Chromium 154, Linux (second host) | In front, same as Chrome 150; behind another tab, the capture without `captureBeyondViewport` took 2,267 ms and the capture with it did not answer within 15 seconds |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Window does not move; the page sees `resize`, `visualViewport` resize, and `ResizeObserver` events; behind another tab, the capture without `captureBeyondViewport` took 2,221 ms and the capture with it did not answer within 15 seconds |
| Edge 156, Windows (Windows host) | Same as Chrome 156; the capture behind another tab took 2,234 ms |
| Brave 156, Windows (Windows host) | In front, same as Chrome 156, with a viewport 50 pixels shorter; behind another tab both captures returned, within 2,376 ms |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P3: `Page` and isolated-world reads

**On Chromium 154, a check that fired on every reading with `Runtime.enable` on and on none without
it did not fire for `Page.enable` or an isolated-world read, and nothing else the page recorded
changed. On Chrome 150 and Chrome for Testing 149 nothing the page recorded changed either, but the
only check run there read nothing even with `Runtime.enable` on.** The Chromium check's only
positive controls send `Runtime.enable`, so its silence does not show that a page cannot detect
`Page` or an isolated world (What this does not show). Each variant ran on a new tab after a warm-up
load. The page recorded `navigator.webdriver` (`true` in every variant, as the pipe
makes it), the keys of `window.chrome` (`loadTimes`, `csi`, `app`), `document.hasFocus()` (`true`),
`document.visibilityState` (`visible`), the resource timing list (`/img.png`), and the
`Error.stack` getter count of the stage-1 probe, which logs an `Error` with a counting getter to
`console.debug` at load and every 250 ms.

On the first host, one run per browser:

| Variant | What changed against the network-only tab |
| --- | --- |
| `Page.enable` before the load | Nothing recorded. The session received `Page.frameStartedNavigating`, `frameStartedLoading`, `frameNavigated`, `domContentEventFired`, `loadEventFired`, and `frameStoppedLoading` |
| `Page.createIsolatedWorld` and `Runtime.evaluate` there, reading `visibilityState`, `hasFocus()`, and `innerText` | Nothing recorded |
| Scroll-to-load scripts in an isolated world | Scroll events (6 on Chrome, 7 on Chrome for Testing), the `IntersectionObserver` on a sentinel at the foot of the page firing `true` then `false`, and the lazy image's request, which also joined the resource timing list. The reset left `scrollY` at 0 |
| The same scripts in the main world, as `scrollToLoadLazyContent` runs them (`src/main/services/backgroundRenderer.ts:215-262`) | The same, with one scroll event more |
| `SCROLL_UNLOCK_SCRIPT` first, on a page whose `html` and `body` carry inline `overflow: hidden`, then `overflow: clip` | The unlock script returned `null` and changed no style: programmatic scrolling still moved the page, so `pickRoot` found it scrollable. The page saw the same scrolling as above |
| `Runtime.enable` before the load, as a positive control | Nothing recorded. The `Error.stack` getter was read zero times |

In three of the eight runs with the scroll scripts (the `overflow: clip` run on Chrome, and the
main-world and `overflow: hidden` runs on Chrome for Testing), the page also recorded one `focus`
event. No run without the scroll scripts recorded one, and one run per variant does not show
whether the scripts or the new tab's activation caused it.

The positive control means the `Error.stack` count cannot show whether a domain is detectable on
these builds: it stayed at zero with the `Runtime` domain on. The comment above the scroll helpers
says "a viewport scroll-locked by overflow: hidden clamps even programmatic scrolling"
(`backgroundRenderer.ts:130-132`); in launched Chrome 150 and Chrome for Testing 149 it did not, for
either inline style.

**A check that detects `Runtime.enable`, on the second host.** There the fixture page also ran
seven candidate checks at load and every 500 ms, and sent each reading to the fixture server with
`navigator.sendBeacon`, so every variant reported the same way; the resource timing list leaves
those requests out. Two control tabs joined the variants: `runtime-enable-late` sends
`Runtime.enable` after the first read, where the other variants act, and `network-only-last` is a
network-only tab opened after both `Runtime.enable` tabs. A candidate passed its control in a run
when every reading with `Runtime.enable` on (the `runtime-enable` tab, and the late tab after the
step) lay on one side of every reading without it (both network-only tabs, and the late tab before
the step). On every tab, a reading that reached the server between the step's start and 200 ms
after its end counts as during the step. On the late tab those readings join neither set; the other
control tabs count every reading. `page-reads` ran five times, which gave 95 readings without
`Runtime.enable` and 47 with it.

| Candidate | Without `Runtime.enable` | With it | Passed its control |
| --- | --- | --- | --- |
| Calls to the page's own `Error.prepareStackTrace` for an `Error` passed to `console.debug` | 0 in every reading | 1 in every reading | 5 of 5 runs |
| Median time of seven `console.debug` calls with a 1 MiB string | 4.0 to 23.2 ms | 9.0 to 48.4 ms | 4 of 5 runs. In run 4 a reading without it, 19.6 ms, exceeded the lowest with it, 11.1 ms |
| The same with a one-character string | 0 to 0.4 ms | 0 to 0.6 ms | None |
| Reads of a `message` getter on a logged `Error` whose `stack` is a plain string | 1 in every reading | 1 in every reading | None |
| Traps called on a logged `Proxy` | 0 | 0 | None |
| Traps called on a logged object whose prototype is a `Proxy` | 1 in every reading | 1 in every reading | None |
| Getter calls on a row passed to `console.table` | 0 | 0 | None |
| The stage-1 `Error.stack` getter count, kept as a reference | 0 in every tab | 0 in every tab | None |

The timings drifted between runs: without `Runtime.enable` they spanned 4.0 to 6.3 ms in run 1 and
10.8 to 23.2 ms in run 3. The `Error.prepareStackTrace` count is the check P3 keeps. Its readings
per variant, over the five runs:

| Variant | Readings with a call |
| --- | --- |
| Network-only (control) | 0 of 35 |
| `Page.enable` before the load | 0 of 36 |
| `Page.createIsolatedWorld` and `Runtime.evaluate` there | 0 of the 10 after the step, which created the isolated world; the tab's other 25 readings came before it |
| Scroll-to-load scripts in an isolated world | 0 of 67, 30 of them during the scrolling |
| The same scripts in the main world | 0 of 66, 30 during the scrolling |
| `SCROLL_UNLOCK_SCRIPT` and the scroll scripts, `overflow: hidden` | 0 of 65, 30 during the scrolling |
| The same, `overflow: clip` | 0 of 66, 30 during the scrolling |
| `Runtime.enable` before the load (control) | 37 of 37 |
| `Runtime.enable` after the first read (control) | 10 of 35: none of the 25 before the step, all 10 after it |
| Network-only, the last tab (control) | 0 of 35 |

In each of the five runs the other facts changed as in the first host's table, apart from the
scroll counts. `Page.enable` and the isolated-world read changed nothing, and the `Page.enable`
session received the same six events. The scroll scripts gave scroll events, the sentinel's
`IntersectionObserver` firing `true` then `false`, and one request for the lazy image, which joined
the resource timing list; the reset left `scrollY` at 0. They gave 6 scroll events in an isolated
world in every run and 6 or 7 in the main world and on the lock fixtures, so the main world did not
always record one more. The unlock script returned `null` on both lock fixtures. By the first
read, the lock fixtures had recorded no `visualViewport` resize, where the other tabs had recorded
one. `Runtime.enable` changed none of the listed facts. In one of the fifty tabs, the late
`Runtime.enable` tab of run 4, the page recorded one `focus` event, before the step ran; no scroll
tab recorded one.

**A commit signal without the `Page` domain.** On the browser connection,
`Target.targetInfoChanged` for the tab carried the new URL after the document's
`Network.responseReceived` and before its `Network.loadingFinished`. It also fired for a
`history.pushState`, which commits no document, and did not fire for a navigation answered with
`204 No Content`, which commits nothing. Chromium 154 gave the same events in the same order in each
of the five runs.

On the Windows host, `page-reads` ran once per browser, with the second host's script and its
detector candidates. On Chrome, Edge, and Brave 156 the `Error.prepareStackTrace` check passed its
control: it read 0 in every reading without `Runtime.enable` (21, 19, and 20 readings) and 1 in all
9 with it. It read 0 in every reading of the `Page.enable`, isolated-world, and scroll tabs. The
median time of `console.debug` with a 1 MiB string also separated its control in each of these
runs; no other candidate did. The listed facts changed as on the second host: nothing for
`Page.enable`, which received the same six events, or for the isolated-world read, and 5 to 9
scroll events, the sentinel firing `true` then `false`, and one request for the lazy image on each
scroll tab. The unlock script returned `null` on both lock fixtures. Every tab on all three
browsers, the network-only controls included, recorded one `focus` event, so on this desktop that
event says nothing about the scroll scripts. The commit signal gave the same events in the same
order on all three.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | No change in the listed facts from `Page` or isolated-world reads; the `Error.stack` check failed its positive control, and the `Error.prepareStackTrace` check did not run on the first host; scrolling is visible to the page through scroll and intersection events and lazy loads |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | No change in the listed facts from `Page` or isolated-world reads; the `Error.prepareStackTrace` check passed its control in all five runs and did not fire for either; scrolling is visible to the page as on Chrome 150 |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | No change in the listed facts from `Page` or isolated-world reads; the `Error.prepareStackTrace` check passed its control in one run and did not fire for either; scrolling is visible to the page as on Chrome 150 |
| Edge 156, Windows (Windows host) | Same as Chrome 156 |
| Brave 156, Windows (Windows host) | Same as Chrome 156 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P4: Popups, new tabs, and cross-site navigation

**Awaiting `Network.enable` before resuming stalls a tab a page opens with no JavaScript opener,
and the document request of a tab the browser opens with a URL appears on no CDP session.** The
`newtabs` configuration opened a tab eight ways from a fixture page, with each order of setup. Its
`Network.enable` carried the buffer limits only, without `enableDurableMessages`, the parameter the
protocol's deadlock note names (spec, lines 1463-1469). The second column says whether the
target's `TargetInfo` carried an `openerId`.

| How the tab opened | `openerId` | Awaited order | Pipelined order |
| --- | --- | --- | --- |
| `target=_blank` link, clicked | Yes | `Network.enable` did not answer within 15 seconds and the tab stayed paused; after the timeout the script resumed it and the document request was recorded | All commands answered within 17 ms; document request recorded |
| `target=_blank rel=opener` link | Yes | Answered within 8 ms; document request recorded | Document request recorded |
| `window.open` | Yes | Answered within 8 ms; document request recorded | Document request recorded |
| `window.open` with `noopener` | Yes | `Network.enable` did not answer within 15 seconds, as for the `_blank` link | Document request recorded |
| Link clicked with Ctrl (`Input.dispatchMouseEvent`) | No | Attached paused, setup answered; the document request reached the fixture and appeared on no CDP session | Same as awaited |
| Link clicked with the middle button | No | Same as Ctrl-click | Same |
| `Target.createTarget` with the URL | No | Same as Ctrl-click | Same |
| `Target.createTarget` on `about:blank`, then `Page.navigate` | No | Document request recorded | Document request recorded |

Every new tab attached with `waitingForDebugger: true`. For the three tabs the browser opened with a
URL, the document request was missing from every session in every run; the first request the tab's
session reported, when there was one, was the page's image. The `popups` configuration, in the
pipelined order, recorded the `_blank` and `window.open` tabs' document requests on their own
sessions and missed the `Target.createTarget` tab's.

**A cross-site navigation keeps the tab's target and CDP session.** A link from site A to site B,
and `Page.navigate` back, produced no `Target.detachedFromTarget`. `Target.getTargetInfo` still
answered for the tab, and the new document request and its subresources appeared on the tab's
existing session. The fixture logged no request that no session reported.

**Bodies of the previous document.** After the tab loaded a page and then navigated, the script
asked for the previous page's document and a 200,000-byte text body:

| `Network.enable` setting | After a cross-site navigation | After a same-site navigation |
| --- | --- | --- |
| Buffer limits only | Both gone: `No resource with given identifier found` | Both gone, the same error |
| With `enableDurableMessages: true` | Both returned | Both returned |
| With `Network.configureDurableMessages` sent after `Network.enable` | Both returned | Both returned |

On the second host, Chromium 154 gave the same answers in every row of both tables, in the three
`popups` runs, and for the cross-site navigation. In the awaited order, `Network.enable` did not
answer within 15 seconds for the `target=_blank` link or for `window.open` with `noopener`, and
answered within 9 ms for the `rel=opener` link and `window.open`. In the pipelined order, every new
tab's commands answered within 151 ms.

On the Windows host, Chrome, Edge, and Brave 156 gave the same answers in every row of both
tables, in the three `popups` runs, and for the cross-site navigation. In the awaited order,
`Network.enable` did not answer within 15 seconds for the `target=_blank` link or for
`window.open` with `noopener`, and answered within 27 ms for every other tab. In the order that
sends every command at once, each new tab's document request was recorded except for the three
tabs the browser opened with a URL.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | Awaited setup stalls tabs opened with no JavaScript opener; tabs the browser opens with a URL lose their document request; cross-site navigation keeps the session; durable messages keep the previous document's bodies |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | Same as Chrome 150 |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Same as Chrome 150 |
| Edge 156, Windows (Windows host) | Same as Chrome 150 |
| Brave 156, Windows (Windows host) | Same as Chrome 150 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P5: Out-of-process iframes and workers

**A frame's document request and a worker's script request appear on the parent's session, and
each frame's and worker's own requests on its own session.** A page on site A loaded a same-site iframe, a cross-site
iframe on site B with a dedicated worker of its own, a dedicated worker, and a shared worker, and
each fetched one text file.

| Request | Session that reported it |
| --- | --- |
| The page's fetch, the same-site iframe's document and fetch | The page's |
| The cross-site iframe's document | The page's |
| The cross-site iframe's fetch and its worker's script | The iframe's (type `iframe`, attached as a child of the page) |
| The dedicated worker's script | The page's |
| The dedicated worker's fetch | The worker's (type `worker`, child of the page) |
| The cross-site iframe's worker's fetch | That worker's (child of the iframe) |
| The shared worker's script | The page's |
| The shared worker's fetch | The shared worker's (type `shared_worker`, attached on the browser connection, not as a child of the page) |

Every request the fixture logged appeared on a session.

On the second host, Chromium 154 reported every request on the same session as in the table, and
every request the fixture logged appeared on a session. Its auto-attach also attached, on the
browser connection, two targets of type `browser_ui` with `chrome://omnibox-popup.top-chrome/` URLs
and one of type `background_page` for `chrome-extension://nkeimhogjdpnpccoofpliimaahmaaome/`, an
extension no run installed. The script's URL filter left them unrecorded. The `pipe` run attached
the same three.

On the Windows host, Chrome, Edge, and Brave 156 reported every request on the same session as in
the table, and every request the fixture logged appeared on a session. Auto-attach also attached the
browser's own targets on the browser connection, which the URL filter left unrecorded: on Chrome
the `background_page` of `nkeimhogjdpnpccoofpliimaahmaaome`, the `service_worker` of
`fignfifoniblkonapihmkfakmlgkbkcf` ("Google Network Speech"), and two `browser_ui` targets; on Edge
five `background_page` targets and one `service_worker` of its built-in extensions; on Brave
none.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | As in the table above |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | Same as Chrome 150; auto-attach also attaches `browser_ui` and `background_page` targets, which the URL filter skips |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Same as Chrome 150; auto-attach also attaches two extension targets and two `browser_ui` targets, which the URL filter skips |
| Edge 156, Windows (Windows host) | Same as Chrome 150; auto-attach also attaches six targets of built-in extensions |
| Brave 156, Windows (Windows host) | Same as Chrome 150; no other target attached |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P6: WebRTC

**`--webrtc-ip-handling-policy=disable_non_proxied_udp` holds on every browser measured, and
`--force-webrtc-ip-handling-policy` has no effect on any.** With the SOCKS5 fixture as proxy,
the script gathered ICE candidates with no ICE servers three ways: from an isolated world on the
first tab's `about:blank` before any navigation, from the main world of a loaded `http` page (the
spec probe's method), and from an isolated world on that page.

| Switch | `about:blank`, isolated world | Loaded page, main world | Loaded page, isolated world |
| --- | --- | --- | --- |
| None | One UDP host candidate with an mDNS name | The same | The same |
| `--webrtc-ip-handling-policy=disable_non_proxied_udp` | None | None | None |
| `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` only | One UDP host candidate with an mDNS name | The same | The same |

The isolated world on `about:blank` gave the same result as the loaded page in every case, so the
check needs no page of its own. On the second host, Chromium 154 gave the same three rows.

On the Windows host, Chrome, Edge, and Brave 156 gave the same three rows.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | The policy switch holds; the `force` switch does not; `about:blank` gives the page's result |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | Same as Chrome 150 |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Same as Chrome 150 |
| Edge 156, Windows (Windows host) | Same as Chrome 150 |
| Brave 156, Windows (Windows host) | Same as Chrome 150 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P7: The pipe on each platform

**The pipe works on Linux on every browser measured, with no TCP listener and no
`DevToolsActivePort` file.** `Browser.getVersion` answered over the pipe 176 ms after spawn on
Chrome, 138 ms on Chrome for Testing, and 263 ms on Chromium 154 on the second host, where the
launcher control run took 961 ms and the third `pipe` run, made for P19, 211 ms. On all three
browsers, auto-attach attached the existing `about:blank` tab without an explicit attach,
`navigator.webdriver` read `true`, and the browser and its child processes held no listening TCP
socket. They held one listening Unix socket, `SingletonSocket` in a `/tmp` directory
(`/tmp/org.chromium.Chromium.<random>` on Chromium), which the browser profile links to as
`SingletonSocket` beside `SingletonLock` and `SingletonCookie`. The names match the process
singleton the spec cites (lines 746-749), and on the first host a second launch on the same browser
profile exits at once (P14).

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux (distribution package) | Works: no TCP listener, no `DevToolsActivePort`, one Unix singleton socket |
| Chrome for Testing 149, Linux (vendor archive) | Same as Chrome 150 |
| Chromium 154, Linux (distribution package, second host) | Same as Chrome 150 |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Snap or Flatpak build of any product, Linux | Not measured on either host: the first has no browser Snap, the second has no `snap`, and neither has `flatpak` |
| Chrome 156.0.8078.80, Windows 11 Pro 25H2 build 26200.9711 (per-machine installer) | Works: no TCP listener, no `DevToolsActivePort`, no Singleton files in the profile; control: `PARTIAL`, one loopback listener (`127.0.0.1:4846`) and the file |
| Edge 156.0.4314.58, Windows 11 Pro 25H2 build 26200.9711 (per-machine installer) | Works: no TCP listener, no `DevToolsActivePort`, no Singleton files in the profile; control: `PARTIAL`, one loopback listener (`127.0.0.1:6853`) and the file |
| Brave 156.1.98.63, Windows 11 Pro 25H2 build 26200.9711 (per-machine installer) | Works: no TCP listener, no `DevToolsActivePort`, no Singleton files in the profile; control: `PARTIAL`, one loopback listener (`127.0.0.1:13031`) and the file |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

The maintainer measured the Windows rows on 2026-11-03 with the P7 runbook's script, run under
Electron 45.1.0 with `ELECTRON_RUN_AS_NODE=1` from native PowerShell in a Windows checkout, with
nothing under WSL2. `Browser.getVersion` answered over the pipe 283 ms after spawn on Chrome and
Edge and 122 ms on Brave, auto-attach attached the existing `about:blank` tab, and
`navigator.webdriver` read `true`. The six JSON results, a pipe run and a control run per browser,
are in
[a comment on issue #1828](https://github.com/thebristolsound/birdbrain/issues/1828#issuecomment-6615435372).
Each control run, the same arguments plus `--remote-debugging-port=0`, opened one loopback
listener and wrote `DevToolsActivePort`, so the listener and file checks fire on that machine and
the pipe runs' zeros count. A maintainer run on macOS, or a follow-up issue, fills the macOS row.
The ruling on decision D1 asks for the pipe measured on Windows and macOS before the clicked-Capture
step (spec, lines 405-409 and 1291-1294). On 2026-11-05 the maintainer ruled that stage-2 step 4
does not wait on the macOS answer, and that the launched browser is not offered on macOS until it
passes (ruling 2 in [`docs/plans/2026-10-31-capture-engine-stage-2.md`](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-31-capture-engine-stage-2.md)).

### P8: When the pipe closes

**The browser exits when the pipe closes, and a restart from inside the browser ends it without
bringing it back.** A helper process launched the browser and then went away three ways:

| What the helper did | Browser exited after the script's clock started |
| --- | --- |
| Killed with `SIGKILL`, as if Birdbrain crashed | 100 ms on Chrome, 101 ms on Chrome for Testing (the polling interval); the clock started at the kill |
| Exited normally without `Browser.close` | About 600 ms; the clock started 400-500 ms before the helper exited |
| Closed both pipe streams and kept running | About 600 ms; the clock started 400-500 ms before the helper closed the pipe |

The rows are not comparable. In the last two the helper acts 1,500 ms after it writes
`p8-holder.json`, while the script starts its clock 1,000 ms after it finds that file, polling every
100 ms. Going by those waits and the 100 ms poll for the browser, the browser exited within about
200 ms of the pipe closing, close to the crash row. That figure is worked out from the script's
waits, not measured: the result files also record when the helper exited (`holderExitedAfterMs`),
and this document does not report that value. About 600 ms stands as an upper bound.

On the first host, no process naming the browser profile was left in any case. For a restart, the
script typed `chrome://restart` into the address bar through the X Test extension. The browser
exited with code 0, and the pipe closed within the 400 ms the script waits after the last key. No
process naming the browser profile appeared in the six seconds after, by a 25 ms poll, none ran 12
seconds later, and the screen was empty. Whether "Relaunch to update" takes the same path as
`chrome://restart` was not checked.

On the second host, Chromium 154 exited 603 ms after the kill, and 719 ms and 810 ms after the clock
started in the other two rows. In the second row the result also records the helper's exit, 496 ms
after the clock started, so the browser exited between about 120 and 225 ms after the helper did.
In the second and third rows, one process naming the browser profile was still running when the
script checked, just after the browser process had gone. The script killed it, so whether it would
have exited on its own is not known. The restart gave the same answer as on Chrome.

On the Windows host, the helper's three ways gave these times from the script's clock, which
starts as on Linux:

| What the helper did | Chrome 156 | Edge 156 | Brave 156 |
| --- | --- | --- | --- |
| Killed (`TerminateProcess`, which Node uses for `SIGKILL` on Windows) | 107 ms | 111 ms | 114 ms |
| Exited normally without `Browser.close` | 544 ms; the helper exited at 443 ms | 436 ms; the helper exited at 436 ms | 523 ms; the helper exited at 444 ms |
| Closed both pipe streams and kept running | 546 ms | 773 ms | 630 ms |

So after a normal exit the browser went within about 100 ms of the helper, at the script's 100 ms
poll. No process naming the browser profile was left in any run. The restart did not run: it types
`chrome://restart` into the address bar, and the Windows run sent no key presses.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | Exits within 0.6 s of the pipe closing, an upper bound; a restart exits and does not return |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | Exits within 0.81 s of the clock starting in every row; one process naming the profile outlived the browser process after a normal exit and after a closed pipe; a restart exits and does not return |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Exits within 0.55 s of the clock starting in every row; no process left; restart not measured |
| Edge 156, Windows (Windows host) | Exits within 0.78 s of the clock starting in every row; no process left; restart not measured |
| Brave 156, Windows (Windows host) | Exits within 0.63 s of the clock starting in every row; no process left; restart not measured |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P9: Service workers

**A response a service worker served stays in the page's record, with no remote endpoint, and the
worker's own fetches appear twice.** A fixture page registered a worker that answers one URL with a
response it builds, one from Cache Storage, and passes the navigation and one URL through to the
network. On the controlled second load, the page's session reported the document and each fetch
with `fromServiceWorker` true and `serviceWorkerResponseSource` `network`, `fallback-code`, or
`cache-storage`. The document response carried an empty `remoteIPAddress` and port 0, and the
fetch responses carried no remote address at all.
`Network.getResponseBody` on the page's session returned every body, including the one the worker
built.

The worker attached twice with the same `targetId`: once on the browser connection and once as a
child of the page's session. Its own fetches of the navigation and of the passed-through URL, with
the fixture's address and port, appeared on both sessions under the same request ids. The
worker's install-time fetch for Cache Storage and its script appeared on its sessions only. Every
request the fixture logged appeared on some session.

On the second host, Chromium 154 gave the same answers: the same sources, the same missing
endpoints, every body returned, and the worker attached twice under one `targetId` with its own
fetches on both sessions.

On the Windows host, Chrome, Edge, and Brave 156 gave the same answers: the same sources, the same
missing endpoints, every body returned, and the worker attached twice under one `targetId` with its
own fetches on both sessions.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | Worker-served responses on the page's session with their source and no endpoint; the worker's own requests on two sessions of one target |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | Same as Chrome 150 |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Same as Chrome 150 |
| Edge 156, Windows (Windows host) | Same as Chrome 150 |
| Brave 156, Windows (Windows host) | Same as Chrome 150 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P10: Back-forward cache and speculative loads

**A restore from the back-forward cache leaves no network event on the tab, and the engine's setup
turns prerendering off.** In four runs per browser (same-site and cross-site, cache disabled and
not), `history.back()` restored the page from the back-forward cache: the page recorded `pageshow`
with `persisted` true. The tab's session received no event at all, the fixture received no request,
and the only trace was `Target.targetInfoChanged` on the browser connection with the restored URL.

A page with speculation rules for one prerender and one prefetch produced no prerender target. The
fixture received both URLs with `Sec-Purpose` `prefetch` and `prefetch;prerender`, and the tab's
own session reported both as requests of type `Prefetch`. A diagnostic run with `Preload.enable`
reported the prerender's final status as `PrerenderingDisabledByDevTools`. Following each link then
gave a `Document` request on the tab's session whose response had `fromPrefetchCache` true and the
fixture's address, with no new request at the fixture; the prerendered page's own fetch went to the
fixture after the click.

On the second host, Chromium 154 gave the same answers in all four back-forward runs and in both
speculation runs, including the `PrerenderingDisabledByDevTools` status.

On the Windows host, all four back-forward runs gave Chrome 150's answer on Chrome, Edge, and
Brave 156. Chrome and Edge gave its speculation answers too, including the
`PrerenderingDisabledByDevTools` status. Brave made no speculative load: the fixture received
neither URL before the clicks, the diagnostic run reported both speculative fetches as
`PrefetchNotEligiblePreloadingDisabled` and the `prerender` rule as `PreloadingDisabled`, and
following each link fetched the page from the fixture.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | Back-forward restore: no network event, only `Target.targetInfoChanged`; prerender disabled under CDP; prefetches on the tab's session |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | Same as Chrome 150 |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Same as Chrome 150 |
| Edge 156, Windows (Windows host) | Same as Chrome 150 |
| Brave 156, Windows (Windows host) | Back-forward restore as on Chrome 150; no speculative load, which the `Preload` domain reports as disabled |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P11: Message order

**On Chrome 150 and Chrome for Testing 149 the stream kept causal order across a tab's sessions in
150 steps. On Chromium 154, two steps' requests arrived before the previous step's
`loadingFinished`.** A page, a cross-site iframe on its own session, and a dedicated worker on its
own session fetched in a strict chain: each fetch began only after the previous one, in another
context, had finished. The fixture saw the 150 requests in chain order. On the browser connection,
every step's `Network.requestWillBeSent` arrived after the previous step's `requestWillBeSent`,
`responseReceived`, and `loadingFinished`, on both browsers of the first host. One run per browser
does not show the order is guaranteed.

On the second host, Chromium 154's fixture also saw the requests in chain order, and no step's
`requestWillBeSent` arrived before the previous step's `requestWillBeSent` or `responseReceived`.
In 2 of the 149 steps that follow another, it arrived before the previous step's `loadingFinished`.
The result file counts those steps and does not name them, so which contexts they joined is not
known.

On the Windows host, Chrome, Edge, and Brave 156 each kept causal order in all 150 steps, and the
fixture saw the requests in chain order.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | No inversion in 150 cross-session steps |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | In 2 of 149 steps, the request arrived before the previous step's `loadingFinished`; no other inversion |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | No inversion in 150 cross-session steps |
| Edge 156, Windows (Windows host) | Same as Chrome 156 |
| Brave 156, Windows (Windows host) | Same as Chrome 156 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P12: Body fetching cost

**Fetching every body as it finishes cost Electron's main process 3.4 to 3.8 seconds of CPU for
about 230 MB of bodies, and with durable messages Chrome for Testing returned a wrong body without
an error.** The `bodies` configuration ran in Electron's main process, as decision D4 places
the client. It loaded fifteen pages in one tab, alternating sites A and B so every navigation
crossed sites, or staying on site A (`--probe-sites=same`). Pages 0 to 13 each fetched 40 text
bodies of 2,000, 20,000, 200,000, and 1,000,000 bytes, about 12 MB a page. Page 14 fetched eight
bodies of 9,000,000 bytes, 72 MB, which is more than the 50 MB buffer. Each body is a known payload,
so the script compared every fetched body with what the fixture served. The process's CPU time
(`process.cpuUsage`) and event-loop delay (`monitorEventLoopDelay`, 10 ms resolution) cover the
browsing only. The table reports the second batch run of these configurations, made after the
script began recording the details of a mismatched body; every other configuration ran once.

| Mode (Chrome 150 / Chrome for Testing 149) | Browsing | Main-process CPU | Event-loop delay, 99th percentile and maximum | Bodies returned | Not returned |
| --- | --- | --- | --- | --- | --- |
| `Network` events only, no body fetched | 12.3 s / 12.2 s | 0.65 s / 0.66 s | 11 and 24 ms / 11 and 31 ms | none asked | none asked |
| Every body at `loadingFinished` | 15.8 s / 13.5 s | 4.45 s / 4.08 s | 82 and 140 ms / 64 and 93 ms | 599 / 598 | 1 / 2: `Request content was evicted from inspector cache` |
| Each page's bodies after it loads, as a Capture would, cross-site | 19.5 s / 17.7 s | 3.85 s / 3.84 s | 32 and 110 ms / 45 and 97 ms | 596 / 596 | 4 / 4 on page 14, evicted |
| The same, same-site | 17.9 s / 17.5 s | 3.74 s / 3.77 s | 32 and 112 ms / 32 and 109 ms | 595 / 595 | 4 / 4 on page 14, evicted |
| The same, cross-site, `enableDurableMessages` | 17.3 s / 19.7 s | 4.00 s / 4.73 s | 33 and 134 ms / 46 and 187 ms | 596 / 598 | 4 / 2 on page 14, evicted |
| The same, cross-site, `Network.configureDurableMessages` | 18.8 s / 17.1 s | 3.93 s / 3.90 s | 40 and 111 ms / 41 and 145 ms | 596 / 596 | 4 / 4 on page 14: `No data found for resource with given identifier` |

The pipe carried about 2.8 MB without bodies and 219 to 240 MB with them. Against the events-only
run, fetching every body added about 3.4 to 3.8 seconds of CPU for 225 to 234 MB, 15 to 16 ms of
CPU per MB or about 6 ms per body. In the Capture-time modes, pages 0 to 13 lost no body; only the
page larger than the buffer did. After the fifteenth page, the script asked again for every body
of the run: only the last page's were returned (6 to 8 of 600), in every Capture-time mode.

Every body Chrome 150 returned equalled its payload. Chrome for Testing returned one wrong body in
each durable-message mode: a 9,000,000-byte payload came back as 5,877,053 bytes
(`configureDurableMessages`) and as 7,951,424 bytes (`enableDurableMessages`), equal to the payload
up to byte 2,097,152 and different after it, with no error. The first batch run of the same
configurations, before the script recorded details, counted three wrong bodies in Chrome for
Testing's `enableDurableMessages` mode and none elsewhere; the second run wrote to the same file
names, so no output of the first survives to show it. No wrong body appeared without durable
messages.

On the second host, the six configurations ran once each, in Electron 45.1.0's main process
against Chromium 154:

| Mode (Chromium 154, second host) | Browsing | Main-process CPU | Event-loop delay, 99th percentile and maximum | Bodies returned | Not returned |
| --- | --- | --- | --- | --- | --- |
| `Network` events only, no body fetched | 12.3 s | 1.22 s | 12 and 56 ms | none asked | none asked |
| Every body at `loadingFinished` | 15.6 s | 7.96 s | 134 and 194 ms | 599 | 1: `Request content was evicted from inspector cache` |
| Each page's bodies after it loads, as a Capture would, cross-site | 18.3 s | 5.00 s | 53 and 117 ms | 596 | 4 on page 14, evicted |
| The same, same-site | 20.4 s | 6.55 s | 49 and 236 ms | 595 | 4 on page 14, evicted |
| The same, cross-site, `enableDurableMessages` | 16.5 s | 4.84 s | 49 and 117 ms | 596 | 4 on page 14, evicted |
| The same, cross-site, `Network.configureDurableMessages` | 16.4 s | 4.71 s | 50 and 108 ms | 596 | 4 on page 14: `No data found for resource with given identifier` |

The pipe carried 2.7 MB without bodies and 222 to 241 MB with them. Against the events-only run,
fetching added 3.5 to 6.7 seconds of CPU for 216 to 234 MB, 16 to 29 ms per MB: the most for every
body at `loadingFinished`, the least for the cross-site Capture-time modes. At Capture time, pages
0 to 13 lost no body, and after the fifteenth page only page 14's six bodies were returned, in
every Capture-time mode. Every body Chromium returned equalled its payload, in the durable-message
modes too. The command that reads these figures from the result files is under
[The probe](#the-probe).

An hour of browsing was not measured; the per-megabyte figure is what this run supports.

On the Windows host, the six configurations ran once per browser, in Electron 45.2.1's main
process:

| Mode (Chrome / Edge / Brave 156, Windows host) | Browsing | Main-process CPU | Event-loop delay, 99th percentile and maximum | Bodies returned | Not returned |
| --- | --- | --- | --- | --- | --- |
| `Network` events only, no body fetched | 12.9 s / 12.9 s / 13.0 s | 0.92 s / 0.94 s / 0.69 s | 23 and 26 ms / 24 and 39 ms / 23 and 27 ms | none asked | none asked |
| Every body at `loadingFinished` | 14.2 s / 14.3 s / 14.1 s | 3.66 s / 4.09 s / 3.33 s | 28 and 945 ms / 25 and 845 ms / 25 and 882 ms | 599 each | 1 each, evicted |
| Each page's bodies after it loads, cross-site | 16.0 s / 17.4 s / 15.8 s | 3.44 s / 4.41 s / 3.03 s | 25 and 186 ms / 25 and 262 ms / 19 and 169 ms | 596 each | 4 each on page 14, evicted |
| The same, same-site | 16.4 s / 17.3 s / 16.2 s | 3.80 s / 4.80 s / 3.08 s | 21 and 259 ms / 25 and 265 ms / 20 and 197 ms | 595 each | 4 each on page 14, evicted |
| The same, cross-site, `enableDurableMessages` | 15.3 s / 16.7 s / 15.1 s | 3.38 s / 5.31 s / 2.72 s | 21 and 160 ms / 24 and 277 ms / 19 and 149 ms | 596 each | 4 each on page 14, evicted |
| The same, cross-site, `Network.configureDurableMessages` | 15.4 s / 16.6 s / 15.2 s | 3.34 s / 4.53 s / 2.52 s | 20 and 178 ms / 25 and 239 ms / 19 and 160 ms | 596 each | 4 each on page 14: `No data found for resource with given identifier` |

The pipe carried 2.9 MB without bodies and 222 to 241 MB with them. Against the events-only run,
fetching added 1.8 to 4.4 seconds of CPU for 216 to 234 MB, about 8 to 20 ms per MB: the least on
Brave, the most on Edge. At Capture time, pages 0 to 13 lost no body, and after the fifteenth page
only page 14's six bodies were returned. Every body returned equalled its payload, in the
durable-message modes too. Fetching every body at `loadingFinished` gave one event-loop delay of 845
to 945 ms on each browser, where the 99th percentile stayed under 30 ms; one run per browser does
not show where in the run it fell.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | About 16 ms of main-process CPU per MB fetched; event-loop delay up to 140 ms; only a page larger than the buffer lost bodies at Capture time; no wrong body |
| Chrome for Testing 149, Linux | The same costs; with either durable-message setting, one body of 9,000,000 bytes returned short and wrong without an error |
| Chromium 154, Linux (second host) | 16 to 29 ms of Electron 45.1.0's main-process CPU per MB fetched; event-loop delay up to 236 ms; only a page larger than the buffer lost bodies at Capture time; no wrong body, durable messages included |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | About 12 ms of Electron 45.2.1's main-process CPU per MB fetched; one event-loop delay of 945 ms when fetching at `loadingFinished`; only a page larger than the buffer lost bodies at Capture time; no wrong body |
| Edge 156, Windows (Windows host) | About 14 to 20 ms per MB; one delay of 845 ms; otherwise the same as Chrome 156 |
| Brave 156, Windows (Windows host) | About 8 to 11 ms per MB; one delay of 882 ms; otherwise the same as Chrome 156 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P13: Traffic around the proxy

**In a loopback-only network namespace, behind a SOCKS5 or an HTTP proxy, every TCP connection
the browser attempted went to the proxy, and no DNS query left. The IPv6 reachability check of
Chrome's host resolver tried UDP connects to a public address; every one failed, and none sent a
byte.**

The spec's Egress wrapper ran first, with the probe in place of `pnpm test <file>`:

```shell
unshare -rn sh -c 'ip link set lo up && ELECTRON_RUN_AS_NODE=1 xvfb-run --auto-servernum node_modules/.bin/electron <S>/probe.mjs egress --probe-variant=socks --probe-tag=spec-wrapper'
```

It exited with code 1. `unshare -r` maps the caller to root inside the namespace, and Chrome refused
to start: `Running as root without --no-sandbox is not supported. See https://crbug.com/638180.`
The runs reported here add a mount namespace, so that `/etc/resolv.conf` can point at the probe's
DNS listener on `127.0.0.1:53`, and a nested user namespace that maps the caller's own uid and gid
back. Under it the browser started with its sandbox on: each renderer's `Seccomp` field in
`/proc/<pid>/status` read 2. The commands are under [The probe](#the-probe). Each ends in
`&& wait`, which returns 0 whatever the background DNS listener exited with, so a run's exit code
covers the browser run and not the listener. The Direct runs show the listener working, since it
logged their queries; in the SOCKS5 and HTTP runs it logged none, and the exit code does not tell
that apart from a listener that had stopped.

Each run passed `--log-net-log`, left the browser idle for 120 seconds, then loaded a page that
names invented hosts in a `dns-prefetch` link, a `preconnect` link, an `http` image, an `https`
image, an anchor, and a `fetch`. The SOCKS5 and HTTP runs also passed
`--proxy-bypass-list=<-loopback>`, so the fixture page went through the proxy, and
`--webrtc-ip-handling-policy=disable_non_proxied_udp`. The namespace had only `lo`, and the page
read `navigator.onLine` as `false`.

| Run, both browsers | TCP connections attempted (net log) | DNS queries at the listener | UDP connects attempted (net log) | Asked of the proxy |
| --- | --- | --- | --- | --- |
| Direct | The fixture page only | A and HTTPS records for every host the browser or the page named except the anchor's, the `dns-prefetch` and `preconnect` hosts included | `127.0.0.1:53`, which sent the queries; `[2001:4860:4860::8888]:443`, 18 times on Chrome and 26 on Chrome for Testing, each failing with `net_error` -109 and sending nothing | No proxy |
| SOCKS5 | The proxy only | None | `[2001:4860:4860::8888]:443` only: 14 times on Chrome and 6 on Chrome for Testing, each failing with -109 and sending nothing | Every host the browser and the page named, by name, except the `dns-prefetch` host and the anchor's |
| HTTP | The proxy only | None | The same: 13 times on Chrome and 6 on Chrome for Testing | The same hosts except the `preconnect` one, as `CONNECT` for `https` and absolute URLs for `http` |

The script does not produce the UDP connect counts, the `net_error` value, or the tie to the
reachability check in the next paragraph: `summarizeNetLog` keeps each address once, records no
error code, and matches resolver events only when they name a host. Those figures come from reading
the raw net logs outside the script. This document holds neither that reading nor the logs, which
stayed in `<S>/out` on the probe host, so nobody can check them from here.

Each UDP socket to `2001:4860:4860::8888` belongs to a net log source that logged
`HOST_RESOLVER_MANAGER_IPV6_REACHABILITY_CHECK` with `cached: false` and `ipv6_available: false`,
one socket per check the browser did not answer from its cache. In the SOCKS5 and HTTP runs every
such check ran inside the connect job that connected to the proxy. No `UDP_BYTES_SENT` event names
that address. No QUIC session appears in any net log; no fixture served QUIC, so this does not show
QUIC under a proxy.

Through the HTTP proxy, CDP reported the proxy's own address and port as `remoteIPAddress` and
`remotePort` for the fixture page and for the `403` the proxy returned for the refused image. Through
SOCKS5 it reported the proxy's endpoint for the fixture page, as the spec's probe found.

Every host outside loopback the first host's P13 runs saw, in the net logs, the DNS listener, or
the proxy logs: `android.clients.google.com`, `clients2.google.com`, `update.googleapis.com`, and
`www.google.com` from both browsers; `optimizationguide-pa.googleapis.com`,
`safebrowsingohttpgateway.googleapis.com`, and, in the Direct run only, `safebrowsing.googleapis.com`
from Chrome; the address `2001:4860:4860::8888`; and the page's invented `dns-prefetch`,
`preconnect`, `img`, `tls`, and `fetch` hosts under `egress-probe.test`. The anchor's host was never
looked up or requested. Method lists the hosts the other configurations' proxy refused.

**On the second host, Chromium 154's lookups in the Direct run left the namespace.** The spec's
wrapper, run with `--probe-browser=chromium`, exited with code 1 after the same `Running as root
without --no-sandbox is not supported` line. Before each of the three runs under the nested user
namespace, a lookup from Node's own resolver reached the DNS listener and failed with `ENOTFOUND`,
the listener's answer (`dnscheck.cjs`, under [The probe](#the-probe)), so the bind mount and the
listener worked. In those runs each renderer's `Seccomp` field read 2 and the page read
`navigator.onLine` as `false`:

| Run, Chromium 154, second host | TCP connections attempted (net log) | DNS queries at the listener | UDP connects attempted (net log) | Asked of the proxy |
| --- | --- | --- | --- | --- |
| Direct | The fixture page, and 87 attempts at 32 public IPv4 addresses on ports 443 and 80, each failing with `os_error` 101, `ENETUNREACH` | A and AAAA records for the page's five invented hosts; none for the browser's own hosts | `[2001:4860:4860::8888]:443`, 8 times, each failing with `net_error` -109 and sending nothing | No proxy |
| SOCKS5 | The proxy only | None but the check's | The same, 9 times | Every host the browser and the page named, by name, except the `dns-prefetch` host and the anchor's |
| HTTP | The proxy only | None but the check's | The same, 8 times | Every host the browser and the page named except the `dns-prefetch`, `preconnect`, and anchor hosts, as `CONNECT` for `https` and absolute URLs for `http` |

In the Direct run, all 14 of the browser's resolver jobs ran as `HOST_RESOLVER_SYSTEM_TASK`, the
operating system's resolver, and the net log has no UDP socket to the listener. That resolver
answered with public addresses for the browser's own hosts and failed for the page's invented ones,
whose queries reached the listener. Every public address the browser tried was in one of its
answers. The host's `/etc/nsswitch.conf` reads `hosts: mymachines mdns_minimal [NOTFOUND=return]
resolve files myhostname dns`. Inside the same kind of namespace, with only `lo` and the same bind
mount, `getent -s hosts:resolve ahosts www.google.com` returned eight addresses and `getent -s
hosts:files` found none: the NSS `resolve` module, which asks the host's `systemd-resolved`,
answered from a namespace with no network. So the browser's own host names were looked up outside
the namespace, and the browser received real addresses for them. The SOCKS5 and HTTP runs logged no
resolver job. Each run logged as many IPv6 reachability checks not answered from its cache as UDP
connects, as on the first host.

Through the HTTP proxy, CDP again reported the proxy's address and port for the fixture page and for
the refused image, and through SOCKS5 the proxy's endpoint for the fixture page. Every host outside
loopback the second host's P13 runs saw, in the net logs, the DNS listener, or the proxy logs:
`android.clients.google.com`, `clients2.google.com`, `optimizationguide-pa.googleapis.com`,
`update.googleapis.com`, and `www.google.com` in all three runs; `safebrowsing.googleapis.com` in
the SOCKS5 run only; the address `2001:4860:4860::8888`; the 32 IPv4 addresses of the Direct run;
the page's invented hosts under `egress-probe.test`; and `listener-check.egress-probe.test`, the
check's own lookup. The anchor's host was never looked up or requested. The figures come from the
command under [The probe](#the-probe), which reads the raw net logs.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | Behind SOCKS5 or HTTP, no TCP connection and no DNS query went around the proxy; the IPv6 reachability check's UDP connects to `2001:4860:4860::8888` failed and sent nothing; the HTTP proxy's endpoint is the reported remote address |
| Chrome for Testing 149, Linux | Same as Chrome 150, with fewer hosts of its own |
| Chromium 154, Linux (second host) | Behind SOCKS5 or HTTP, the same as Chrome 150. Direct, the browser resolved through the operating system, whose `resolve` module answered from outside the namespace, and its connections to the public addresses failed |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome, Edge, Brave, Windows (Windows host) | Not measured: the runs need a loopback-only network namespace with a DNS listener in it, which the Windows host has no counterpart for in the script |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P14: Seeding mechanics

**A launch with `--no-startup-window` answers on the pipe without a window, and `Browser.close`
writes cookies from `Storage.setCookies` to disk.** The seeding launch answered `Browser.getVersion`
in 122 ms on Chrome and 215 ms on Chrome for Testing, had no page target, drew nothing on the screen,
and was still running three seconds later. `Storage.setCookies` set a persistent cookie, a session
cookie, and a `SameSite=Lax` cookie for `127.0.0.1`. `Browser.close` ended the process with code 0
in 165 ms and 73 ms, and the profile's `Default/Cookies` database then held all three rows,
including the session cookie with `is_persistent` 0.

**A session cookie did not survive a restart on Chrome, and did on Chrome for Testing.** A windowed
launch on the same browser profile sent the fixture `fixture_persist` and `fixture_lax` on Chrome,
and those two plus `fixture_session` on Chrome for Testing.

**A second launch on a browser profile in use exits with code 0 and never answers.** While the
windowed browser ran, another `--no-startup-window` launch on the same browser profile exited with
code 0 after 36 ms on Chrome and 47 ms on Chrome for Testing. Its pipe never answered
`Browser.getVersion`, and the running browser opened no tab.

On the second host, Chromium 154 gave Chrome's answers. The seeding launch answered in 919 ms, had
no page target, drew nothing, and was running three seconds later; its one target was the
`background_page` of P5. `Browser.close` ended it with code 0 in 146 ms, and all three cookies were
on disk. After the restart the fixture received `fixture_persist` and `fixture_lax`, not
`fixture_session`. The second launch on the busy profile exited with code 0 after 452 ms without
answering, and the running browser opened no tab.

On the Windows host, Chrome, Edge, and Brave 156 gave Chrome 150's answers. The seeding launch
answered in 119 ms, 168 ms, and 146 ms, had no page target, showed no window of its own, and was
running three seconds later; its one target on Chrome and Edge was the `background_page` of P5, and
Brave had none. `Browser.close` ended it with code 0 in 94 ms, 146 ms, and 84 ms, and all three
cookies were on disk, in `Default/Network/Cookies`, with the session cookie's `is_persistent` 0.
After the restart the fixture received `fixture_persist` and `fixture_lax`, not `fixture_session`.
The second launch on the busy profile exited with code 0 after 51 ms, 44 ms, and 69 ms without
answering, and the running browser opened no tab.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | Seeding launch works without a window; cookies reach disk; the session cookie is gone after a restart; a launch on a busy profile exits 0 at once |
| Chrome for Testing 149, Linux | Same, except that the session cookie was still sent after the restart |
| Chromium 154, Linux (second host) | Same as Chrome 150; the launch on a busy profile exited 0 after 452 ms |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Same as Chrome 150; the launch on a busy profile exited 0 after 51 ms |
| Edge 156, Windows (Windows host) | Same as Chrome 150; 44 ms |
| Brave 156, Windows (Windows host) | Same as Chrome 150; 69 ms |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P15: Preferences written before first launch

**The browser kept `credentials_enable_service: false` written into a new browser profile, and did
not offer to save a password.** The script wrote `{"credentials_enable_service": false}` as
`Default/Preferences` before the first launch. `chrome://prefs-internals` then showed the value
`false` with the metadata `user_controlled`, `user_modifiable`, and `extension_modifiable`, and the
file still held `false` after `Browser.close`. After a sign-in on a fixture form, typed with
`Input.insertText`, the screen showed no "Save password?" bubble. In a control run without the
written file, the value was `true` (`default`), and the bubble appeared with the fixture username
and password filled in.

In both runs, and on both browsers, the browser tried to reach
`passwordsleakcheck-pa.googleapis.com` and `content-autofill.googleapis.com` through the proxy,
which refused them, so no request reached Google. The written preference did not stop either
attempt. The proxy log the script writes keeps no timestamps, so it does not show whether the
attempts came before or after the sign-in.

On the second host, Chromium 154 gave the same answers in both runs: `false` with
`user_controlled` and no bubble with the written file, `true` with `default` and the filled-in
bubble without it, and refused attempts to reach both hosts in each run.

On the Windows host, Chrome, Edge, and Brave 156 kept the written preference: `false` with
`user_controlled` and no bubble with the written file, `true` with `default` and a filled-in bubble
without it ("Save password?" on Chrome and Brave, "Save your password?" on Edge), and `false` in
the file after `Browser.close`. Only Chrome tried to reach `passwordsleakcheck-pa.googleapis.com`
and `content-autofill.googleapis.com`, in both runs. Edge tried `edge.microsoft.com`,
`config.edge.skype.com`, `arc.msn.com`, `www.bing.com`, and `clients2.google.com`; Brave tried
`variations.brave.com`, `go-updater.brave.com`, `usage-ping.brave.com`, and `clients2.google.com`.
The proxy refused every one.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | Kept; no save-password offer; the browser still tried to reach the leak-check host, and the proxy refused it |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | Same as Chrome 150 |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Same as Chrome 150 |
| Edge 156, Windows (Windows host) | Kept; no save-password offer; no attempt to reach the leak-check host |
| Brave 156, Windows (Windows host) | Kept; no save-password offer; no attempt to reach the leak-check host |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P16: Cookies at rest

**With the host as it is, neither browser stored its cookies under a key from the operating
system; with a new unlocked keyring on a private bus, both did. Electron's
`getSelectedStorageBackend()` did not predict what the browser did.** A fixture set one
persistent cookie. After `Browser.close`, the script read the first three bytes of its
`encrypted_value` in the copied `Cookies` database, and the browser's own histograms from
`--enable-logging=stderr --v=1`. Electron's main process, in a run of its own under each of the same
three setups, reported `safeStorage.getSelectedStorageBackend()`, `isEncryptionAvailable()`, and the
first three bytes of `encryptString`. The app reaches `safeStorage` at
`src/main/services/signingKey.ts:27`, never calls `getSelectedStorageBackend()`, and decides whether
a key protects its data with `isEncryptionAvailable()` (`signingKey.ts:58-60`, :64, :76;
`src/main/services/persona/personaSessions.ts:196-198`). Each GNOME run, browser or Electron, had a
private bus and a keyring directory of its own, so the table compares setups, not one shared
session.

| Session | Chrome 150 and Chrome for Testing 149 | Electron 44.5.1 `safeStorage` | Match |
| --- | --- | --- | --- |
| This host as it is: no desktop, the session bus's keyring locked | The Secret Service key provider failed to unlock (`OSCrypt.FreedesktopSecretKeyProvider.InitStatus` 10, `UnlockFailed`); cookie prefix `v10` | `basic_text`; encryption not available | No key from the operating system on either side; the backend name does not say the browser tried the Secret Service |
| `XDG_CURRENT_DESKTOP=GNOME`, a private bus, a new unlocked `gnome-keyring` | Key provider ready (`InitStatus` 0); cookie prefix `v11` | `gnome_libsecret`; available; prefix `v11` | Yes |
| `XDG_CURRENT_DESKTOP=GNOME`, a private bus with no Secret Service | Key provider found no service (`InitStatus` 6, `NoService`); cookie prefix `v10` | `gnome_libsecret`; encryption not available | No: Electron names `gnome_libsecret` while the browser used no Secret Service key |

In every session, the `v11` prefix came with a working Secret Service key and `v10` without one,
and `isEncryptionAvailable()` was true exactly when the browser wrote `v11`. The private bus had no
service activation (its configuration is under [The probe](#the-probe)), so the GNOME runs never
reached the host's own keyring. The runs on the host as it is did: the browser asked the host's
Secret Service to unlock the locked login keyring and got a failure. Whether a prompt was shown is
not known.

On the second host, Chromium 154 and Electron 45.1.0 ran the two GNOME setups, each in a run of its
own with a new key store directory. `DESKTOP_SESSION` was `omarchy` in the browser runs, inherited
from the host.

| Session, second host | Chromium 154 | Electron 45.1.0 `safeStorage` | Match |
| --- | --- | --- | --- |
| The host as it is: the Hyprland session's bus and its login keyring | Not run: on that bus the browser could reach the Operator's own login keyring | Not run, for the same reason | Not measured |
| `XDG_CURRENT_DESKTOP=GNOME`, a private bus, a new unlocked `gnome-keyring` | Key provider ready (`InitStatus` 0); cookie prefix `v11` | `gnome_libsecret`; available; prefix `v11` | Yes |
| `XDG_CURRENT_DESKTOP=GNOME`, a private bus with no Secret Service | Key provider found no service (`InitStatus` 6); cookie prefix `v10` | `gnome_libsecret`; encryption not available | No, as on the first host |

So the key store behind Chromium's `v11` cookie was the Secret Service of `gnome-keyring`, and
`isEncryptionAvailable()` was again true exactly when the browser wrote `v11`. Chromium also logged
`OSCrypt.SecretPortalKeyProvider.InitStatus` 1 in both runs and kept a `portal` entry under
`os_crypt` in `Local State`; this probe did not look up what that status means. The Operator's
`chromium-flags.conf` on the second host adds `--password-store=gnome-libsecret`, which the runs
kept out (Method).

On the Windows host the key store is the operating system's own, with no desktop setups to
compare, so only the host as it is ran. Chrome, Edge, and Brave 156 each wrote the fixture's cookie
with the prefix `v10`, and each profile's `Local State` held `audit_enabled` and `encrypted_key`
under `os_crypt`. Chrome and Brave logged `OSCrypt.AppBoundEncryption.SupportLevel` 4,
`OSCrypt.AppBoundProvider.KeyRetrieval.Status` 1, `OSCrypt.DPAPIProvider.Status` 0, and
`OSCrypt.EncryptorKeyCount` 2, with one key available and one temporarily unavailable; this probe did not look up what
those values mean. Edge logged no `OSCrypt` histogram to standard error. In Electron 45.2.1's main
process, `safeStorage.isEncryptionAvailable()` was true, `encryptString` gave the prefix `v10`, and
`getSelectedStorageBackend` is not a function on Windows.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | As in the table: `v10` on this host and with no Secret Service, `v11` with an unlocked keyring |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | `v11` under `gnome-keyring`'s Secret Service, matching Electron 45.1.0's `safeStorage`; `v10` with no Secret Service, where Electron still names `gnome_libsecret`; the host as it is not run |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Cookie prefix `v10`; `Local State` holds `encrypted_key`; Electron 45.2.1's `safeStorage` available with prefix `v10` |
| Edge 156, Windows (Windows host) | Same as Chrome 156; no `OSCrypt` histograms logged |
| Brave 156, Windows (Windows host) | Same as Chrome 156 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P17: The shortcut

**Under X11 with no window manager, `globalShortcut` fired while the launched browser had the
keyboard.** Electron's main process registered `CommandOrControl+Shift+F9`;
`globalShortcut.register` returned `true`. With a launched Chrome window clicked into focus, the X
Test extension pressed `a`, the shortcut, and `b`. The callback ran once. The page saw `a`, the
Control and Shift key presses, and `b`, but not the F9 press. P17 concerns Electron, not the
launched browser, so its rows are per platform and Linux desktop session.

| Platform and session | Answer |
| --- | --- |
| Linux, X11 under Xvfb, no window manager or desktop | Registered and fired once; the page did not receive the shortcut's key (first host) |
| Linux, Hyprland on Wayland | Not measured: the second host runs one, but a reading means sending key presses into that live desktop session, which the reruns did not do; they did not run `shortcut` |
| Linux, GNOME on Wayland | Not measured on this host: no desktop session |
| Linux, GNOME on X11 | Not measured on this host: no desktop session |
| Linux, KDE Plasma on Wayland or X11 | Not measured on this host: no desktop session |
| Windows 11 Pro 25H2 (Windows host) | Not measured: a reading means sending key presses into the live desktop, which the Windows run did not do |
| macOS | Not measured on this host: the host runs Linux |

### P18: DevTools

**Opening DevTools on a recorded tab left the engine's session attached and recording.** The script
opened DevTools on the tab twice, with `Target.openDevTools` and with F12 through the X Test
extension. Each time DevTools opened docked in the window, and its front end appeared as a target
of type `other` with a `devtools://` URL, auto-attached on the browser connection. The engine's
session on the tab received no `Target.detachedFromTarget`, the next navigation's document request
appeared on it, and `Runtime.evaluate` still answered there. On the second host, Chromium 154 gave
the same answers both ways.

On the Windows host, `Target.openDevTools` gave the same answer on Chrome, Edge, and Brave 156.
F12 was not pressed, since the Windows run sent no key presses.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | The engine's session survives DevTools opening |
| Chrome for Testing 149, Linux | Same as Chrome 150 |
| Chromium 154, Linux (second host) | Same as Chrome 150 |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | The engine's session survives `Target.openDevTools`; F12 not tried |
| Edge 156, Windows (Windows host) | Same as Chrome 156 |
| Brave 156, Windows (Windows host) | Same as Chrome 156 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P19: Banners

**No "controlled by automated test software" infobar appeared in the engine's launch
configuration.** Screenshots of the whole display after the first navigation showed:

- Chrome 150: a "Can't update Chrome" bubble with a **Reinstall Chrome** button, which this
  outdated build shows on its own. It takes the keyboard: while the script was written, a Return
  meant for the address bar pressed **Reinstall Chrome**, which opened a tab for
  `google.com/chrome` that the proxy fixture refused. P8 and P18 press Escape first.
- Chrome for Testing 149: the infobar "Chrome for Testing v149.0.7827.55 is only for automated
  testing. For regular browsing, use a standard version of Chrome", with **Download Chrome**. It
  sits above the page and shortened the viewport by 56 pixels (P2).
- Chromium 154, on the second host, in the third `pipe` run: no infobar and no bubble. In P2's run
  its viewport was 1,050 × 917, the same as Chrome's.

The P13 runs, which pass `--log-net-log`, showed Chrome's unsupported-flag infobar on both
browsers of the first host: "You are using an unsupported command-line flag: --log-net-log=…
Stability and security will suffer." On Chrome for Testing it appeared in place of the Chrome for
Testing infobar. Chromium 154 showed the same infobar in all three of its P13 runs.

On the Windows host the script captured the browser's own window, not the whole display. Chrome
and Edge 156 showed no infobar and no bubble. Brave 156 showed an infobar, "Brave uses
privacy-preserving product analytics to estimate the overall usage of certain features", with
**Got it** and **Disable**, which shortened its viewport by 50 pixels (P2).

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | No automation infobar; an outdated-build bubble that takes the keyboard |
| Chrome for Testing 149, Linux | No automation infobar; the Chrome for Testing infobar |
| Chromium 154, Linux (second host) | No automation infobar and no other banner; the unsupported-flag infobar with `--log-net-log` |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | No automation infobar and no other banner |
| Edge 156, Windows (Windows host) | Same as Chrome 156 |
| Brave 156, Windows (Windows host) | No automation infobar; Brave's product analytics infobar |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

### P20: Discovery

**On the first host only Google Chrome is installed at a known path, and Chrome for Testing reports
itself as `Chrome`.** The `discover` configuration launched nothing. Of the Linux paths that
`playwright-core` 1.63.0 lists for Chrome and Edge channels (`lib/coreBundle.js:33222-33276`), only
`/opt/google/chrome/chrome` exists. On `PATH`, `google-chrome` and `google-chrome-stable` resolve to
`/opt/google/chrome/google-chrome`; `microsoft-edge`, `microsoft-edge-stable`, `brave-browser`,
`brave`, `chromium`, and `chromium-browser` are absent. `snap list` shows no browser, and `flatpak`
is not installed. The Chrome for Testing builds sit in Playwright's cache, which no install-location
table names.

`Browser.getVersion` gave Chrome for Testing 149 the product `Chrome/149.0.7827.55` and a user agent
ending `Chrome/149.0.0.0 Safari/537.36`, the same form as branded Chrome. Neither field tells the
two apart; the `--version` output and the infobar do.

**On the second host, `chromium` on `PATH` is a launcher that adds the Operator's own switches, and
Chromium also reports itself as `Chrome`.** There `discover` found none of the Playwright paths and
two names on `PATH`, `/usr/bin/chromium` and `/usr/bin/brave-origin`, neither of them a link;
`snap` and `flatpak` are not installed. `/usr/bin/chromium` starts `/usr/lib/chromium/chromium`
with the switches from the Operator's `chromium-flags.conf` ahead of the caller's arguments
([Second host](#second-host)), so a launch through it does not run Birdbrain's argument list
alone. Chromium 154 gave the product `Chrome/154.0.8037.97` and a user agent ending
`Chrome/154.0.0.0 Safari/537.36`, the same form as branded Chrome.

On the Windows host, `discover` checked the Windows rows of Birdbrain's own install table
(`INSTALL_LOCATIONS` in `src/main/services/launchedBrowser/discovery.ts`) under `LOCALAPPDATA`,
`PROGRAMFILES`, and `PROGRAMFILES(X86)`. Chrome and Brave were under `C:\Program Files` and Edge
under `C:\Program Files (x86)`; nothing was under `LOCALAPPDATA`, and Brave Origin and Chromium were
absent. The `App Paths` keys under `HKLM` named the same three files, `HKCU` had none, and none of
`chrome.exe`, `msedge.exe`, or `brave.exe` was on `PATH`. In a separate run the same day for #1831,
not part of this probe, Birdbrain's `discoverBrowsers` found the same three
([comment on #1831](https://github.com/thebristolsound/birdbrain/issues/1831#issuecomment-6660582734)).
Chrome and Brave gave the product `Chrome/156.0.8078.80`; Edge gave
`Edg/156.0.4314.58` and a user agent ending `Edg/156.0.0.0`, where the other two end
`Safari/537.36`.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | `/opt/google/chrome/chrome`, reached through `/usr/bin/google-chrome` |
| Chrome for Testing 149, Linux | Playwright's cache only; product string `Chrome/149.0.7827.55` |
| Edge, Linux | Not found at `/opt/microsoft/msedge/msedge` or on `PATH`; not measured on this host beyond that |
| Brave, Linux | Not found on `PATH`; no installed package lists its location; product string not measured on this host |
| Chromium, Linux (first host) | Not found on `PATH`, as a Snap, or as a Flatpak |
| Chromium 154, Linux (second host) | `/usr/bin/chromium`, Arch's launcher, which starts `/usr/lib/chromium/chromium` and adds the switches in `chromium-flags.conf`; product string `Chrome/154.0.8037.97`. No Snap or Flatpak: neither tool is installed |
| Chrome 156, Windows (Windows host) | `C:\Program Files\Google\Chrome\Application\chrome.exe`, a per-machine install; product string `Chrome/156.0.8078.80` |
| Edge 156, Windows (Windows host) | `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`; product string `Edg/156.0.4314.58` |
| Brave 156, Windows (Windows host) | `C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe`; product string `Chrome/156.0.8078.80` |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux. `playwright-core` lists Chrome and Edge under `/Applications` (`lib/coreBundle.js:33224`, :33252), read and not checked |

### P23: Global `WebSocket` in the main process

**Electron's main process has a global `WebSocket`, and it drove a launched browser in port mode.**
In Electron 44.5.1's main process, `typeof WebSocket` was `function`. The `electron-ws`
configuration launched each browser with `--remote-debugging-port=9335`, read
`/json/version`, connected with that global `WebSocket`, and received `Browser.getVersion`. The same
configuration under `ELECTRON_RUN_AS_NODE` gave the same answers. P23 concerns Electron, so its
rows are per platform. On the second host, Electron 45.1.0's main process gave the same answers
against Chromium 154, as did the run under `ELECTRON_RUN_AS_NODE`.

On the Windows host, Electron 45.2.1's main process gave the same answers against Chrome, Edge,
and Brave 156, as did the runs under `ELECTRON_RUN_AS_NODE`. In the main-process run against Brave,
the browser did not exit within ten seconds of `Browser.close`, and the script killed it.

| Platform | Answer |
| --- | --- |
| Linux | Global `WebSocket` present in the main process; Electron 44.5.1's connected to Chrome 150 and Chrome for Testing 149 in port mode, and Electron 45.1.0's to Chromium 154 on the second host |
| Windows 11 Pro 25H2 (Windows host) | Global `WebSocket` present in Electron 45.2.1's main process; it connected to Chrome, Edge, and Brave 156 in port mode |
| macOS | Not measured on this host: the host runs Linux |

### P24: MHTML equivalence

**`Page.captureSnapshot` in launched Chrome 150 and Chromium 154 matched `wc.savePage` part for
part on the fixture, and Chrome for Testing did not, because of its field-trial testing
configuration.** The
`electron-mhtml` configuration loaded the fixture page in a window configured like
`renderPageInHiddenWindow` (`backgroundRenderer.ts:385-397`, without the consent filter) and saved
it with `wc.savePage(path, 'MHTML')`, as the renderer does at `backgroundRenderer.ts:519`, and with
`Page.captureSnapshot` over `wc.debugger`. The page had a stylesheet with a background image, an
image, a same-site and a cross-site iframe, and text written by a script. The fixture ports were
fixed so every capture saw the same URLs. The comparison parsed each file into parts and compared
the header names, each part's `Content-Location`, type, transfer encoding, and the SHA-256 of its
decoded body, with the per-load frame token in `cid:frame-…@mhtml.blink` references masked.

| Compared with Electron's `wc.savePage` | Result |
| --- | --- |
| Electron's `Page.captureSnapshot` | Same header names, the same seven parts, every digest equal |
| Chrome 150 `Page.captureSnapshot` | The same |
| Chrome for Testing 149 `Page.captureSnapshot` | Three extra `text/javascript` parts (`cid:js-…`), a `<script>` added to each HTML part, and a re-serialized stylesheet |
| Chrome for Testing 149 with `--disable-field-trial-config` | The same as `wc.savePage` |

On the second host the comparison ran against Electron 45.1.0's `wc.savePage`:

| Compared with Electron 45.1.0's `wc.savePage`, second host | Result |
| --- | --- |
| Electron 45.1.0's `Page.captureSnapshot` | Same header names, the same seven parts, every digest equal |
| Chromium 154 `Page.captureSnapshot` | The same |

On the Windows host the comparison ran against Electron 45.2.1's `wc.savePage`. Electron's
`Page.captureSnapshot` and Chrome, Edge, and Brave 156's each gave the same header names, the same
seven parts, and every digest equal.

| Product and platform | Answer |
| --- | --- |
| Chrome 150, Linux | Equal to `wc.savePage` in Electron 44.5.1 on this fixture |
| Chrome for Testing 149, Linux | Differs by default; equal with `--disable-field-trial-config` |
| Chromium 154, Linux (second host) | Equal to `wc.savePage` in Electron 45.1.0 on this fixture |
| Edge, Brave, Linux | Not measured: neither is installed on the first host; on the second, neither Edge nor regular Brave is installed, and Brave Origin was not launched (Method) |
| Chrome 156, Windows (Windows host) | Equal to `wc.savePage` in Electron 45.2.1 on this fixture |
| Edge 156, Windows (Windows host) | Same as Chrome 156 |
| Brave 156, Windows (Windows host) | Same as Chrome 156 |
| Chromium, Windows | Not measured on the Windows host: not installed |
| Chrome, Edge, Brave, Chromium, macOS | Not measured on this host: the host runs Linux |

## What this does not show

- Edge and Brave on Linux, macOS, builds installed with `snap` or `flatpak`, or any Chrome version but 150 and 156,
  and any other Chromium version. On the Windows host, P13, P17, P8's restart, and P18's F12 did not
  run. On the second host, neither `shortcut` (P17) nor P16's host-as-is runs ran.
  The Chrome 150 here is a build old enough to show its own update bubble.
- Brave Origin. The second host has it installed, and no run launched it (Method).
- Any Electron but three: 44.5.1 on the first host, 45.1.0 on the second, and 45.2.1 on the Windows
  host, for the configurations
  that need Electron's main process (Method). A difference between a Chrome row and the Chromium
  row of one entry may come from the browser, the Electron version, or the host.
- Anything beyond one run per configuration per browser (two for P12 on the first host; on
  Chromium, five for P3 and three for `pipe`). Timings and costs are from those runs, on two
  machines: the Chrome rows on a 4-CPU WSL2 host with Electron 44.5.1 and the Chromium rows on an
  18-CPU native one with Electron 45.1.0, so a timing or cost from one does not compare with one
  from the other. The Windows rows come from a third machine, with its desktop in use.
- The browser's own traffic while it considers itself online. Inside P13's namespace the page read
  `navigator.onLine` as `false`, and an offline browser may send less of its own traffic.
- A desktop session. The GNOME rows of P16 set `XDG_CURRENT_DESKTOP` on a private bus; they are not
  a GNOME session, and no KWallet ran. P17 ran on Xvfb with no window manager. The second host's
  Hyprland session ran beside the probe, and no run used it.
- A launch with the Egress Direct outside a namespace. Every configuration except P13 ran with the
  proxy fixture as the browser's proxy, so the browser's own traffic would not reach the internet.
- TLS, HTTP/2, HTTP/3, or QUIC. The fixtures speak plain HTTP/1.1 on loopback.
- A pending browser update. P8's restart typed `chrome://restart`.
- An hour of browsing. P12 loaded fifteen pages in under 20 seconds.
- That no detector can tell the engine is attached. P3 covers the listed facts and, on Chromium 154
  only, one check that detects `Runtime.enable`. That check says nothing about a detector built for
  another trace of `Page` or of an isolated world. On Chrome 150 and Chrome for Testing 149 the
  only check was the `Error.stack` count, which failed its positive control.
- Navigations the Operator starts from the browser itself: a typed address, a bookmark, session
  restore, or a link dragged to the tab strip. P4's Ctrl-click and middle-click were sent with
  `Input.dispatchMouseEvent`, not through the X server.
- Whether a screenshot of a background tab is current. The script checked that it held the page's
  content, not that it matched a capture in front.
- MHTML beyond one fixture page: no web fonts, canvas, shadow DOM, or form state.
- The cookie values at rest. P16 read the three-byte prefix of one encrypted value and decrypted
  nothing.
- Why durable messages kept the previous page's bodies in P4 and few bodies across fifteen pages in
  P12.

## Effect on the spec

Each item names the part of the design an answer settles or contradicts. "Settled" means
settled for Linux on the builds measured.

- **Attach before request, step 2** (spec, lines 452-456): contradicted. Waiting for every setup
  command to answer before `Runtime.runIfWaitingForDebugger` stalls a tab a page opens with no
  JavaScript opener: a plain `target=_blank` link or `window.open` with `noopener` (P4). Sending the setup commands and the resume
  together recorded the document request of every page-opened tab. Step 3's "the paused popup did"
  answer holds only for a popup that keeps its opener.
- **Attach before request, "A new tab or popup waits, before its first request"** (spec, lines
  455-456): contradicted for tabs the browser opens with a URL: Ctrl-click, middle-click, and
  `Target.createTarget` with a URL (P4). Their document request is not on any session, so their
  "seen from the first request" flag (spec, line 479) must be false, and a Capture of such a page
  carries no Transaction Record (step 7, line 573). The Validation item "Attach before request"
  (lines 1162-1164) needs a Ctrl-click and a middle-click case. This bears on stage-2 step 4.
- **Attach before request, step 1** (lines 446-451): settled. Auto-attach attached the existing
  first tab without an explicit attach (P7). A service worker attached twice under one `targetId`
  (P9), so "one CDP session per target, keyed by `targetId`" needs the engine to drop the second
  attach, or each of the worker's exchanges is recorded twice. On Chromium 154, auto-attach also
  attached two `browser_ui` targets and an extension's `background_page` target, none of type
  `page` (P5).
- **The closed set of domains, `Page` only if P3 clears it** (lines 471-477): measured, not
  decided. On Chromium 154, a check that fired on every reading with `Runtime.enable` on and on none
  without it did not fire for `Page.enable` or an isolated-world read, in five runs, and the listed
  facts did not change (P3). That check's only positive controls send `Runtime.enable`, so its
  silence does not show that a page cannot detect `Page` or an isolated world (What this does not
  show). On Chrome 150 and Chrome for Testing 149 the listed facts did not change, and no check that
  detects `Runtime.enable` ran. Whether that clears `Page` is for the maintainer.
- **Validation, Page-visible effects** (lines 1198-1200): the item lists the `Error.stack` getter
  count, which read zero with `Runtime.enable` on, on both hosts (P3), so it cannot show that a
  domain is invisible to the page. On Chromium 154 a count of the page's own
  `Error.prepareStackTrace` calls, for an `Error` passed to `console.debug`, passed that control in
  every run. The item needs a check with a passing positive control, such as that one, before it
  can clear a domain.
- **Rollover's commit signal** (step 2, lines 528-534): settled. `Target.targetInfoChanged` on the
  browser connection marks a commit without the `Page` domain; it also fires for a same-document
  URL change, which the document request's absence tells apart (P3).
- **The cut** (step 5, lines 563-569): the cut places an exchange by its `requestWillBeSent`, and on
  every browser measured no step's `requestWillBeSent` arrived before the previous step's, across a
  tab's sessions in 150 causal steps (P11). On Chromium 154, two steps' requests arrived before the
  previous step's `loadingFinished`, so an exchange the page had already finished can still be
  unfinished in the stream at the cut. One run per browser does not prove the order is kept.
- **Bodies** (step 3, lines 535-540) and the rejected alternative of fetching at Capture time (lines
  1222-1226): measured, not settled. On the first host, fetching every body at `loadingFinished`
  cost about 16 ms of main-process CPU per MB and raised the 99th-percentile event-loop delay from
  11 ms to 64-82 ms; on the second, with Electron 45.1.0 and Chromium 154, it cost 29 ms per MB and
  raised it from 12 ms to 134 ms (P12). Without durable messages, any navigation, same-site too,
  drops the previous document's bodies (P4), so a fetch at Capture time reaches only the current
  navigation, which is what a Capture holds; only a page larger than the buffer lost bodies that
  way. Durable messages kept one navigation's bodies in P4 and none across fifteen pages in P12, and
  on Chrome for Testing they returned a wrong body without an error; Chromium 154 returned none. The
  probe caught that only because each payload was known; a running engine has no payload to compare
  with, which weighs against turning durable messages on.
- **Capture sequence, Scroll-to-load** (step 2, lines 593-601): settled. The scroll scripts run over
  `Runtime.evaluate` in an isolated world and behave as in the main world; the page sees scroll
  events, intersection callbacks, and lazy loads (P3). The overflow unlock the step drops did
  nothing on either lock fixture.
- **Capture sequence, screenshot** (step 5, lines 606-611): settled for Chrome 150 and Chrome for
  Testing 149, with an observable cost. `captureBeyondViewport` does not move the window, and the
  page receives `resize`, `visualViewport` resize, and `ResizeObserver` callbacks (P2). Passive
  capture of a tab that is not in front (lines 971-972) can take a screenshot on Chrome 150 (P2).
  Not settled for Chromium 154, Chrome 156 or Edge 156: in front they gave the same results as
  Chrome 150, but behind another tab the step's `captureBeyondViewport` capture did not answer
  within 15 seconds, in one run each, and only the capture without it returned the page; Brave 156
  answered both (P2).
- **Capture sequence, MHTML** (step 6, lines 612-613): settled for Chrome 150 and Chromium 154.
  `Page.captureSnapshot` equals `wc.savePage` part for part on the fixture, Chromium 154's against
  Electron 45.1.0 (P24).
- **Capture sequence, PDF** (step 9, lines 617-620): settled. `Page.printToPDF` works in a windowed
  tab (P1).
- **Tabs, windows, and browser contexts** (lines 499-516): a cross-site navigation keeps the tab's
  target and session (P4). A shared worker's requests arrive on a session attached at the browser
  level, not under any tab (P5); the spec does not say who owns them. DevTools does not detach the
  engine, and its front end is a target of type `other` (P18).
- **What the guarantee does not cover** (lines 484-492): settled. A back-forward restore leaves no
  network event, and `Target.targetInfoChanged` is its only trace (P10). The engine's CDP setup
  disables prerendering, so a speculative load never ran on another target; a prefetch appears on
  the tab's own session, and the navigation it serves is a `Document` exchange with
  `fromPrefetchCache` true (P10). A service worker's response has no remote endpoint (P9).
- **Egress, switches and WebRTC check** (lines 829-852): settled. `--webrtc-ip-handling-policy`
  holds and `--force-webrtc-ip-handling-policy` does nothing in any browser measured, and an
  isolated world on `about:blank` gives the loaded page's result, so the check needs no page of its
  own (P6).
- **Egress, remote endpoint and the browser's own traffic** (lines 853-872): settled for SOCKS5 and
  HTTP proxies on Linux, inside a namespace. No TCP connection and no DNS query went around either
  proxy, and the browser sent host names, not addresses, to both, on Chromium 154 too (P13). The
  remote endpoint check also works for an HTTP proxy, whose endpoint CDP reports. A service
  worker's response carries no endpoint (P9), which the check's "is present" condition already
  skips.
- **Validation, Egress** (lines 1176-1181): contradicted. The wrapper as written does not start the
  browser: inside `unshare -rn` the process runs as root, and Chrome exits with "Running as root
  without --no-sandbox is not supported" (P13). The runs that worked added a nested `unshare -U
  --map-user=<uid> --map-group=<gid>` around the command, and a mount namespace for the DNS
  listener; with both the browser started with the renderer sandbox on. The nested user namespace
  alone was not tried. The item's "no socket to any address but the proxy" would fail on the IPv6
  reachability check's UDP sockets to `2001:4860:4860::8888`, which failed to connect and sent
  nothing; the item needs to say whether it counts sockets or bytes sent. Chromium 154 refused the
  wrapper the same way. On the second host a Direct run in the namespace looked up the browser's own
  hosts through the operating system's resolver, whose `resolve` module answered from outside the
  namespace, and the net log shows those lookups as resolver tasks, not sockets (P13). Under the
  proxies no lookup ran, but a check that counts only sockets would not see one; the item needs to
  say whether a resolver job counts.
- **Validation, Connection** (lines 1182-1184): contradicted as worded. With the pipe the browser
  opens no TCP listener and writes no `DevToolsActivePort`, but it listens on its Unix singleton
  socket (P7). The item needs to say which sockets it means.
- **Chrome features that carry a Persona out** (decision D15, lines 689-695): settled for password
  saving. A `credentials_enable_service` value written before the first launch is kept and stops
  the save-password offer (P15). The browser still tried to reach
  `passwordsleakcheck-pa.googleapis.com` in the sign-in runs, and the probe's proxy refused it; D15
  does not cover that request.
- **The key store** (decision D17, lines 696-707): measured for Linux (P16). On this WSL2 host as it
  is, the launched browser asks the Secret Service for a key, fails on the locked keyring, and
  stores cookies under the `v10` prefix that comes without an operating-system key. Electron's
  `getSelectedStorageBackend()` does not predict the browser's choice; `isEncryptionAvailable()`
  agreed with it in all three sessions. On the second host, Chromium 154 and Electron 45.1.0 agreed
  the same way in the two private-bus sessions; the host as it is was not run there.
- **Cookie seeding** (decision D7, lines 727-734 and 745-749): settled. `--no-startup-window` opens
  the pipe without a window, and `Browser.close` writes `Storage.setCookies` cookies, session
  cookies included, to disk (P14). A seeding launch on a browser profile in use exits with code 0
  within 50 ms on the first host's browsers, and after 452 ms on Chromium 154, and never answers, so
  the engine has to check the profile's lock before launch or read a pipe that closes without
  answering as a browser profile in use. The session-cookie limit the Persona screen states (line
  807) held on Chrome and Chromium and not on Chrome for Testing.
- **Ending the Capture Session and the failure table** (lines 281-286, 1090-1091): settled for
  Chrome 150 and Chrome for Testing 149. The browser exits within 0.6 s, an upper bound, when the
  pipe closes, in each of the three ways the probe closed it, so "a browser left running after
  Birdbrain exits" did not occur. A restart from inside the browser ends it without a relaunch,
  which is the "browser exits" row (P8). Not settled for Chromium 154: its browser process exited
  each way, but after a normal exit and after a closed pipe another process naming the profile was
  still running when the script checked, and the script killed it before it could show whether it
  would stay (P8). The restart ended it as on Chrome.
- **Identification** (lines 302-306) and **decision D23**: Chrome for Testing reports
  `Chrome/149.0.7827.55`, so the product string cannot tell it from branded Chrome (P20). By default
  it applies its field-trial testing configuration, which changed its MHTML (P24), and it shows an
  infobar that shortens the viewport (P2, P19). A CI suite on Chrome for Testing measures a browser
  that differs from branded Chrome in those ways unless it passes `--disable-field-trial-config`,
  and whether that switch is on Chrome's unsupported-flag list was not checked. With that switch, a
  background-tab screenshot took 2,265 ms where branded Chrome took 18 ms, in one run (P2).
  Chromium 154 reports `Chrome/154.0.8037.97`, so the product string does not tell Chromium from
  branded Chrome either (P20). Brave 156 reports `Chrome/156.0.8078.80`, while Edge 156 reports
  `Edg/156.0.4314.58`, a product the engine's identification refuses (#2070).
- **What a page can tell, banners** (lines 895-897): settled. No automation infobar appears (P19).
- **The pipe on Windows and macOS** (decision D1, P7): measured on Windows, where the pipe works on
  Chrome, Edge and Brave 156 with no TCP listener and no `DevToolsActivePort` file, and the control
  runs fired; not measured on macOS. Edge relaunches itself without the pipe when `__COMPAT_LAYER`
  is set in its environment (#2070). The maintainer ruled on 2026-11-05 that stage-2 step 4 does
  not wait on the macOS answer, and that the launched browser is not offered on macOS until it
  passes (ruling 2 in [`docs/plans/2026-10-31-capture-engine-stage-2.md`](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-31-capture-engine-stage-2.md)).
- **The keyboard shortcut** (lines 907-911): works under X11 with no desktop (P17); Wayland and
  desktop sessions are not measured.
- **Where the CDP client runs** (decision D4): measured, not settled. Fetching every body moved the
  main process's 99th-percentile event-loop delay to 64-82 ms and its maximum to 93-140 ms on the
  first host, and to 134 ms and 194 ms with Electron 45.1.0 and Chromium 154 on the second (P12).
  On the Windows host, with Electron 45.2.1, fetching every body at `loadingFinished` gave one delay
  of 845 to 945 ms on each of Chrome, Edge and Brave 156, in one run each (P12). Whether that counts
  as a stall is the threshold D4 leaves open.
- **The port fallback** (decision D1, option B of the CDP client): the global `WebSocket` exists in
  Electron's main process and drives a browser in port mode (P23).
- **Discovery** (lines 294-300): settled for the two hosts only (P20). Arch's `chromium` package
  contradicts "Birdbrain owns the whole argument list" (spec, the paragraph after Identification):
  its `chromium` on `PATH` is a launcher that puts the switches in the Operator's
  `chromium-flags.conf` ahead of Birdbrain's. On the second host those would have added Wayland, a
  password store, and three unpacked extensions (Method). The probe kept them out with an
  `XDG_CONFIG_HOME` holding no `chromium-flags.conf`; a launch of `/usr/lib/chromium/chromium`
  itself was not tried. The browser still wrote its crash-report directory under
  `XDG_CONFIG_HOME`, outside the browser profile (Method).

## The probe

Throwaway; not part of the build. Save the script as `probe.mjs` in a scratch directory outside the
repository, written `<S>` here (`/tmp/p1828` in the first host's batch; the rerun's batch, as
printed here, reads it from the environment), beside the two files below, and run the commands
from the repository root after `scripts/setup-worktree.sh`. Each configuration writes
`result-<configuration>-<browser>[-<options>].json`, and its screenshots, PDFs, MHTML files, and net
logs, to `<S>/out`, or to `PROBE_OUT`. The script runs Python 3 with Pillow and pypdf for
screenshots, key presses, and PDF parsing, and needs `libX11` and `libXtst`.

The script below is the version the rerun's third and fourth parts ran on the second host. The
first host's batch ran the version this document printed when #1842 added it, which git history
keeps. The script below adds three groups of lines to that version, and each part of the rerun ran
with the groups added before it:

1. Before the first part (two `pipe` runs and `discover`): the `chromium` entry in `EXES`, the
   `browserProcesses` field of `pipe`, and `brave-origin` in the names `discover` looks up.
2. Before the second part (the five `page-reads` runs): P3's detector candidates. That is the block
   of `/facts.html` that runs only on a page loaded with `?detect=`, the `/beacon` route and its
   `beacons` list, the filter that keeps `/beacon` out of the resource timing list, and, in
   `page-reads`, the `?detect=` address, the two control variants, the step times, and the
   `detector` and `detectors` fields.
3. Before the third part: `mhtml-chromium.mhtml` in the files `mhtml-compare` reads.

```js
// Throwaway probe for the stage-2 launched-browser probe spike (#1828).
// Launches an installed Chromium browser over --remote-debugging-pipe with a
// Birdbrain-style owned profile, attaches before request as the design spec
// does, and measures its P questions against fixture pages on 127.0.0.1 and
// 127.0.0.2. Runs under Electron's Node (ELECTRON_RUN_AS_NODE=1); the
// electron-* configurations and `bodies` run in Electron's main process.
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { monitorEventLoopDelay } from 'node:perf_hooks'

const SCRIPT = fileURLToPath(import.meta.url)
const ARGS = process.argv.slice(process.argv.findIndex((a) => path.resolve(a) === SCRIPT) + 1)
const CONFIG = ARGS.find((a) => !a.startsWith('-'))
const opt = (n, d) => {
  const a = ARGS.find((x) => x.startsWith(`--probe-${n}=`))
  return a ? a.slice(`--probe-${n}=`.length) : d
}
const has = (n) => ARGS.includes(`--probe-${n}`)
const EXES = {
  chrome: '/usr/bin/google-chrome',
  cft: path.join(os.homedir(), '.cache/ms-playwright/chromium-1228/chrome-linux64/chrome'),
  chromium: '/usr/bin/chromium' // Arch's launcher, which starts /usr/lib/chromium/chromium
}
const BROWSER = opt('browser', 'chrome')
const BTAG = BROWSER + (opt('tag', '') ? '-' + opt('tag', '') : '') // file name stem for screenshots, PDFs, and MHTML
const EXE = EXES[BROWSER] || BROWSER
const VARIANT = opt('variant', '')
const OUT = process.env.PROBE_OUT || '/tmp/p1828/out'
const ELECTRON_MAIN = Boolean(process.versions.electron) && !process.env.ELECTRON_RUN_AS_NODE
const T0 = Date.now()
const now = () => Date.now() - T0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16)
const short = (e) => String((e && e.message) || e).slice(0, 160)
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
const TEXT = (n, seed = 'invented fixture text ') => Buffer.from(seed.repeat(Math.ceil(n / seed.length)).slice(0, n))
const BUFFERS = { maxTotalBufferSize: 50e6, maxResourceBufferSize: 10e6 } // the stage-1 probe's limits

// ---------- fixture servers: 127.0.0.1 (site A) and 127.0.0.2 (site B) ----------
const serverLog = []
const beacons = []
let A, B
const LOAD_SIZES = [2e3, 20e3, 200e3, 1e6]
const loadBody = (url, size) => {
  const line = crypto.createHash('sha256').update(url).digest('hex') + '\n'
  return Buffer.from(line.repeat(Math.ceil(size / line.length)).slice(0, size))
}
const PAGES = {
  '/facts.html': () => `<!doctype html><html><head><title>facts</title>
<style>@media print { body { background-image: url(/print-only.png) } } #lazy { margin-top: 4000px }</style></head>
<body><h1>facts</h1><p>Invented fixture text for the probe.</p><img src="/img.png">
<div><img id="lazy" loading="lazy" src="/lazy.png" width="10" height="10"><div id="sentinel">end</div><div style="height:1200px"></div></div>
<script>
const lock = new URLSearchParams(location.search).get('lock'); if (lock) { document.documentElement.style.overflow = lock; document.body.style.overflow = lock }
const L = (window.__log = { stackRead: 0, scroll: 0, resize: 0, vvResize: 0, ro: 0, io: [], vis: [], focus: [], mutations: [], print: [], mq: [], pageshow: [], keys: [] })
const probeErr = () => { const e = new Error('x'); Object.defineProperty(e, 'stack', { get() { L.stackRead++; return '' } }); console.debug(e) }
probeErr(); setInterval(probeErr, 250)
// P3's detector candidates run only on a page loaded with ?detect=<variant>, and beacon each reading.
const detectTab = new URLSearchParams(location.search).get('detect')
if (detectTab) {
  const C = { prepareStackTrace: 0, messageGetter: 0, proxyTraps: 0, protoProxyTraps: 0, tableGetter: 0 }
  Error.prepareStackTrace = (e, frames) => { if (e && e.p1828) C.prepareStackTrace++; return String(e) + frames.map((f) => '\\n    at ' + f).join('') }
  const traps = (k) => new Proxy({}, Object.fromEntries(['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf'].map((t) => [t, (...a) => { C[k]++; return Reflect[t](...a) }])))
  const BIG = 'x'.repeat(1 << 20)
  const med = (xs) => xs.slice().sort((a, b) => a - b)[xs.length >> 1]
  const time = (f) => { const t = performance.now(); f(); return performance.now() - t }
  let seq = 0
  const detect = () => {
    const c0 = { ...C }
    const big = [], small = []
    for (let i = 0; i < 7; i++) { small.push(time(() => console.debug('s'))); big.push(time(() => console.debug(BIG))) }
    const e1 = new Error('p'); e1.p1828 = true; console.debug(e1)
    const e2 = new Error('q'); Object.defineProperty(e2, 'stack', { value: 'zzz' }); Object.defineProperty(e2, 'message', { get() { C.messageGetter++; return 'q' } }); console.debug(e2)
    console.debug(traps('proxyTraps'))
    console.debug(Object.create(traps('protoProxyTraps')))
    console.table([{ get a() { C.tableGetter++; return 1 } }])
    const r = { seq: seq++, bigStringMs: +med(big).toFixed(2), smallStringMs: +med(small).toFixed(2) }
    for (const k in C) r[k] = C[k] - c0[k]
    navigator.sendBeacon('/beacon?tab=' + detectTab, JSON.stringify(r))
  }
  detect(); setInterval(detect, 500)
}
addEventListener('scroll', () => L.scroll++, { passive: true })
addEventListener('resize', () => L.resize++)
if (window.visualViewport) visualViewport.addEventListener('resize', () => L.vvResize++)
new ResizeObserver(() => L.ro++).observe(document.documentElement)
document.addEventListener('visibilitychange', () => L.vis.push(document.visibilityState))
addEventListener('focus', () => L.focus.push('focus')); addEventListener('blur', () => L.focus.push('blur'))
new MutationObserver((ms) => { for (const m of ms) L.mutations.push(m.target.nodeName + ' ' + m.attributeName + '=' + m.target.getAttribute(m.attributeName)) }).observe(document.documentElement, { attributes: true, subtree: true })
new IntersectionObserver((es) => { for (const e of es) L.io.push(e.isIntersecting) }).observe(document.getElementById('sentinel'))
addEventListener('beforeprint', () => L.print.push('beforeprint')); addEventListener('afterprint', () => L.print.push('afterprint'))
matchMedia('print').addEventListener('change', (e) => L.mq.push('print:' + e.matches))
addEventListener('pageshow', (e) => L.pageshow.push(e.persisted))
addEventListener('keydown', (e) => L.keys.push(e.key))
window.__facts = () => ({ webdriver: navigator.webdriver, chromeKeys: Object.keys(window.chrome || {}), hasFocus: document.hasFocus(), visibility: document.visibilityState,
  resources: performance.getEntriesByType('resource').map((r) => r.name.replace(location.origin, '')).filter((n) => !n.startsWith('/beacon')).sort(), scrollY: Math.round(scrollY), inner: [innerWidth, innerHeight], log: L })
</script></body></html>`,
  '/links.html': () => `<!doctype html><title>links</title>
<a id="blank" target="_blank" href="/popup.html?via=blank">new tab</a> <a id="xs" href="${B}/xs-end.html?via=link">cross-site</a>`,
  '/newtabs.html': () => `<!doctype html><title>newtabs</title>
<p><a id="blank" target="_blank" href="/popup.html?via=blank">target=_blank</a></p>
<p><a id="blank-opener" target="_blank" rel="opener" href="/popup.html?via=blank-opener">target=_blank rel=opener</a></p>
<p><a id="ctrl" href="/popup.html?via=ctrl-click">ctrl-click</a></p>
<p><a id="middle" href="/popup.html?via=middle-click">middle-click</a></p>`,
  '/popup.html': () => `<!doctype html><title>popup</title><p>popup</p><img src="/img.png?popup">`,
  '/xs-start.html': () => `<!doctype html><title>xs-start</title><script>fetch('/big.txt?' + location.search.slice(1))</script>
<a id="xs" href="${B}/xs-end.html?via=link">cross-site</a> <a id="same" href="/xs-same.html">same-site</a>`,
  '/xs-end.html': () => `<!doctype html><title>xs-end</title><img src="/img.png?xs-end">`,
  '/xs-same.html': () => `<!doctype html><title>xs-same</title><img src="/img.png?xs-same">`,
  '/frames.html': () => `<!doctype html><title>frames</title>
<iframe src="/frame-same.html"></iframe><iframe src="${B}/frame-xs.html"></iframe>
<script>new Worker('/worker.js'); new SharedWorker('/shared-worker.js'); fetch('/from-page.txt')</script>`,
  '/frame-same.html': () => `<!doctype html><script>fetch('/from-same-frame.txt')</script>`,
  '/frame-xs.html': () => `<!doctype html><script>fetch('/from-xs-frame.txt'); new Worker('/xs-worker.js')</script>`,
  '/sw/page.html': () => `<!doctype html><title>sw</title><script>
window.__sw = (async () => {
  await navigator.serviceWorker.register('/sw/sw.js', { scope: '/sw/' })
  await navigator.serviceWorker.ready
  if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }))
  const out = {}
  for (const p of ['/sw/synth', '/sw/pass.txt', '/sw/cached.txt']) { const r = await fetch(p + '?' + location.search.slice(1)); out[p] = (await r.text()).length }
  return out
})()
</script>`,
  '/bf/a.html': () => `<!doctype html><title>bf-a</title><script>window.__ps = []; addEventListener('pageshow', (e) => __ps.push('show:' + e.persisted)); addEventListener('pagehide', (e) => __ps.push('hide:' + e.persisted))</script>
<img src="/img.png?bf-a"><a id="same" href="/bf/b.html">same-site</a> <a id="xs" href="${B}/bf/b.html">cross-site</a>`,
  '/bf/b.html': () => `<!doctype html><title>bf-b</title><img src="/img.png?bf-b">`,
  '/spec/start.html': () => `<!doctype html><title>spec-start</title>
<script type="speculationrules">{"prerender":[{"source":"list","urls":["/spec/next.html"]}],"prefetch":[{"source":"list","urls":["/spec/pf.html"]}]}</script>
<a id="next" href="/spec/next.html">next</a> <a id="pf" href="/spec/pf.html">pf</a>`,
  '/spec/next.html': () => `<!doctype html><title>spec-next</title><script>fetch('/spec/next-sub.txt'); window.__act = () => ({ prerendering: document.prerendering, activationStart: performance.getEntriesByType('navigation')[0].activationStart })</script>`,
  '/spec/pf.html': () => `<!doctype html><title>spec-pf</title>`,
  '/order/page.html': () => `<!doctype html><title>order</title><iframe src="${B}/order/frame.html"></iframe><script>
const w = new Worker('/order/worker.js')
const ready = new Promise((r) => addEventListener('message', function h(e) { if (e.data === 'ready') { removeEventListener('message', h); r() } }))
const viaFrame = (i) => new Promise((r) => { const h = (e) => { if (e.data === 'f' + i) { removeEventListener('message', h); r() } }; addEventListener('message', h); frames[0].postMessage(i, '*') })
const viaWorker = (i) => new Promise((r) => { const h = (e) => { if (e.data === 'w' + i) { w.removeEventListener('message', h); r() } }; w.addEventListener('message', h); w.postMessage(i) })
window.__run = async (n) => { await ready; for (let i = 0; i < n; i++) { await (await fetch('/order/p?i=' + i)).text(); await viaFrame(i); await viaWorker(i) } return n }
</script>`,
  '/order/frame.html': () => `<!doctype html><script>addEventListener('message', async (e) => { await (await fetch('/order/f?i=' + e.data)).text(); parent.postMessage('f' + e.data, '*') }); parent.postMessage('ready', '*')</script>`,
  '/mhtml.html': () => `<!doctype html><html><head><title>mhtml</title><link rel="stylesheet" href="/mhtml.css"></head>
<body><h1>mhtml fixture</h1><p>Invented text for the equivalence check.</p><img src="/img.png?mhtml">
<iframe src="/frame-same.html?mhtml"></iframe><iframe src="${B}/mhtml-frame.html"></iframe><div id="dyn"></div>
<script>document.getElementById('dyn').textContent = 'added by script'</script></body></html>`,
  '/mhtml-frame.html': () => `<!doctype html><p>cross-site frame</p><img src="/img.png?xsframe">`,
  '/webrtc.html': () => `<!doctype html><title>webrtc</title><p>webrtc</p>`,
  '/login.html': () => `<!doctype html><title>login</title><form method="post" action="/login">
<input id="u" name="username" autocomplete="username"> <input id="p" name="password" type="password" autocomplete="current-password"> <button>Sign in</button></form>`,
  '/signed-in.html': () => `<!doctype html><title>signed in</title><p>Signed in to the fixture.</p>`,
  '/keys.html': () => `<!doctype html><title>keys</title><script>window.__keys = []; addEventListener('keydown', (e) => __keys.push((e.ctrlKey ? 'Ctrl+' : '') + (e.shiftKey ? 'Shift+' : '') + e.key))</script><p>keys</p>`,
  '/egress.html': () => `<!doctype html><title>egress</title>
<link rel="dns-prefetch" href="//dns-prefetch.egress-probe.test"><link rel="preconnect" href="http://preconnect.egress-probe.test">
<img src="http://img.egress-probe.test/x.png"><img src="https://tls.egress-probe.test/x.png"><a href="http://anchor.egress-probe.test/">anchor</a>
<script>fetch('http://fetch.egress-probe.test/x').catch(() => {})</script>`
}
const SCRIPTS = {
  '/worker.js': `fetch('/from-worker.txt')`,
  '/xs-worker.js': `fetch('/from-xs-worker.txt')`,
  '/shared-worker.js': `fetch('/from-shared-worker.txt')`,
  '/order/worker.js': `onmessage = async (e) => { await (await fetch('/order/w?i=' + e.data)).text(); postMessage('w' + e.data) }`,
  '/sw/sw.js': `self.addEventListener('install', (e) => e.waitUntil(caches.open('c').then((c) => c.add('/sw/cached.txt?install')).then(() => self.skipWaiting())))
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url)
  if (u.pathname === '/sw/synth') return e.respondWith(new Response('synthetic body from the worker', { headers: { 'content-type': 'text/plain' } }))
  if (u.pathname === '/sw/cached.txt') return e.respondWith(caches.match('/sw/cached.txt?install'))
  if (u.pathname === '/sw/pass.txt' || e.request.mode === 'navigate') return e.respondWith(fetch(e.request))
})`
}

function route(req, res, host) {
  const u = new URL(req.url, 'http://x')
  const p = u.pathname
  const cookieNames = (req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => c.split('=')[0])
  serverLog.push({ i: serverLog.length, t: now(), host, method: req.method, url: req.url, cookieNames, purpose: req.headers['sec-purpose'] })
  const send = (status, type, body, extra = {}) => res.writeHead(status, { 'content-type': type, ...extra }).end(body)
  if (p === '/beacon') { let d = ''; req.on('data', (c) => { d += c }); req.on('end', () => { beacons.push({ t: now(), tab: u.searchParams.get('tab'), ...JSON.parse(d) }); res.writeHead(204).end() }); return }
  if (PAGES[p]) return send(200, 'text/html', PAGES[p]())
  if (SCRIPTS[p]) return send(200, 'text/javascript', SCRIPTS[p])
  if (p.endsWith('.png')) return send(200, 'image/png', PNG)
  if (p === '/mhtml.css') return send(200, 'text/css', 'body { background: url(/bg.png) } h1 { color: rgb(1, 2, 3) }')
  if (p === '/big.txt') return send(200, 'text/plain', TEXT(200e3))
  if (p === '/no-content') return res.writeHead(204).end()
  if (p === '/login' && req.method === 'POST') { req.resume(); return res.writeHead(302, { location: '/signed-in.html' }).end() }
  if (p === '/cookies') return send(200, 'text/plain', cookieNames.join(','))
  if (p === '/setcookie') return send(200, 'text/html', '<title>set</title>', { 'set-cookie': 'fixture_at_rest=invented-value; Max-Age=86400; Path=/' })
  if (p.startsWith('/load/r/')) { const size = Number(u.searchParams.get('size')); return send(200, 'text/plain', loadBody(req.url, size)) }
  if (p.startsWith('/load/')) {
    const n = Number(p.slice(6).split('.')[0])
    const urls = n === 14 ? Array.from({ length: 8 }, (_, i) => `/load/r/${n}/${i}?size=9000000`) : Array.from({ length: 40 }, (_, i) => `/load/r/${n}/${i}?size=${LOAD_SIZES[i % 4]}`)
    return send(200, 'text/html', `<!doctype html><title>load ${n}</title><img src="/img.png?load${n}"><script>window.__done = Promise.all(${JSON.stringify(urls)}.map((u) => fetch(u).then((r) => r.arrayBuffer())))</script>`)
  }
  if (p.endsWith('.txt') || p.startsWith('/order/') || p === '/sw/synth') return send(200, 'text/plain', 'fixture ' + req.url)
  send(404, 'text/plain', 'not found')
}
async function startServers() {
  const mk = (host, port) => new Promise((r) => { const s = http.createServer((q, s2) => route(q, s2, host)); s.listen(port, host, () => r(s)) })
  const sa = await mk('127.0.0.1', Number(process.env.PROBE_PORT_A || 0))
  const sb = await mk('127.0.0.2', Number(process.env.PROBE_PORT_B || 0))
  A = 'http://127.0.0.1:' + sa.address().port
  B = 'http://127.0.0.2:' + sb.address().port
}

// ---------- proxy fixtures: they log every destination and forward only to loopback ----------
const isLoopback = (h) => /^127\./.test(h) || h === 'localhost' || h === '::1'
const proxyLog = []
let SOCKS_PORT, HTTP_PROXY_PORT
function startSocks() {
  const s = net.createServer((c) => {
    c.on('error', () => {})
    c.once('data', () => {
      c.write(Buffer.from([5, 0]))
      c.once('data', (req) => {
        const atyp = req[3]
        let host, off
        if (atyp === 1) { host = [...req.subarray(4, 8)].join('.'); off = 8 }
        else if (atyp === 3) { const n = req[4]; host = req.subarray(5, 5 + n).toString(); off = 5 + n }
        else if (atyp === 4) { host = 'ipv6:' + req.subarray(4, 20).toString('hex'); off = 20 }
        else return c.end()
        const port = req.readUInt16BE(off)
        const allowed = isLoopback(host)
        proxyLog.push({ t: now(), kind: 'socks5', host, port, atyp, allowed })
        if (!allowed) return c.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]))
        const up = net.connect(port, host, () => { c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); c.pipe(up); up.pipe(c) })
        up.on('error', () => c.end())
      })
    })
  })
  return new Promise((r) => s.listen(0, '127.0.0.1', () => { SOCKS_PORT = s.address().port; r() }))
}
function startHttpProxy() {
  const s = http.createServer((req, res) => {
    let u
    try { u = new URL(req.url) } catch { return res.writeHead(400).end() }
    const allowed = isLoopback(u.hostname)
    proxyLog.push({ t: now(), kind: 'http', host: u.hostname, port: Number(u.port || 80), allowed })
    if (!allowed) return res.writeHead(403).end()
    const up = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
    up.on('error', () => res.writeHead(502).end())
    req.pipe(up)
  })
  s.on('connect', (req, c) => {
    const [host, port] = req.url.split(':')
    const allowed = isLoopback(host)
    proxyLog.push({ t: now(), kind: 'http-connect', host, port: Number(port), allowed })
    if (!allowed) return c.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    const up = net.connect(Number(port), host, () => { c.write('HTTP/1.1 200 OK\r\n\r\n'); c.pipe(up); up.pipe(c) })
    up.on('error', () => c.end())
  })
  return new Promise((r) => s.listen(0, '127.0.0.1', () => { HTTP_PROXY_PORT = s.address().port; r() }))
}

// ---------- CDP client over the pipe (NUL-framed JSON) or a WebSocket ----------
class Cdp {
  constructor(sendRaw) { Object.assign(this, { sendRaw, id: 0, pending: new Map(), handlers: [], sent: [], bytesIn: 0, msgsIn: 0, closedAt: null }) }
  onMessage(text) {
    this.bytesIn += text.length; this.msgsIn++
    const m = JSON.parse(text)
    if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); clearTimeout(p.timer); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result) }
    else for (const h of this.handlers) h(m)
  }
  send(method, params = {}, sessionId, timeoutMs = 20000) {
    const id = ++this.id
    const msg = { id, method, params }
    if (sessionId) msg.sessionId = sessionId
    this.sent.push(method)
    this.sendRaw(JSON.stringify(msg))
    return new Promise((res, rej) => { const timer = setTimeout(() => { this.pending.delete(id); rej(new Error('timeout ' + method)) }, timeoutMs); this.pending.set(id, { res, rej, timer }) })
  }
  waitEvent(pred, timeoutMs = 10000) {
    return new Promise((res) => {
      const h = (m) => { if (pred(m)) { this.handlers.splice(this.handlers.indexOf(h), 1); clearTimeout(timer); res(m) } }
      const timer = setTimeout(() => { this.handlers.splice(this.handlers.indexOf(h), 1); res(null) }, timeoutMs)
      this.handlers.push(h)
    })
  }
}
function pipeClient(toBrowser, fromBrowser) {
  const cdp = new Cdp((t) => toBrowser.write(t + '\0'))
  let buf = Buffer.alloc(0)
  fromBrowser.on('data', (d) => {
    buf = Buffer.concat([buf, d])
    let i
    while ((i = buf.indexOf(0)) >= 0) { const msg = buf.subarray(0, i).toString('utf8'); buf = buf.subarray(i + 1); cdp.onMessage(msg) }
  })
  fromBrowser.on('close', () => { cdp.closedAt = now() })
  toBrowser.on('error', () => {})
  return cdp
}

// ---------- launch: the design's argument list, with the probe's proxy guard ----------
const launched = []
async function launch({ args = [], profile, pipe = true, port = 9334, env = {}, startUrl = 'about:blank', guard = has('guard'), exe = EXE } = {}) {
  profile = profile || fs.mkdtempSync(path.join(os.tmpdir(), 'p1828-profile-'))
  const a = ['--user-data-dir=' + profile, pipe ? '--remote-debugging-pipe' : '--remote-debugging-port=' + port, '--no-first-run', '--no-default-browser-check', '--disable-sync']
  if (guard) a.push('--proxy-server=socks5://127.0.0.1:' + SOCKS_PORT)
  a.push(...args, ...(opt('extra', '') ? opt('extra', '').split(',') : []))
  if (startUrl) a.push(startUrl)
  const startedAt = now()
  const child = spawn(exe, a, { stdio: ['ignore', 'ignore', 'pipe', pipe ? 'pipe' : 'ignore', pipe ? 'pipe' : 'ignore'], env: { ...process.env, ...env } })
  launched.push({ child, profile })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 4e6) stderr = stderr.slice(-2e6) })
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal, t: now() })))
  let cdp
  if (pipe) cdp = pipeClient(child.stdio[3], child.stdio[4])
  else {
    let ver
    for (let i = 0; i < 100 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json() } catch { await sleep(100) } }
    const ws = new WebSocket(ver.webSocketDebuggerUrl)
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    cdp = new Cdp((t) => ws.send(t))
    ws.onmessage = (e) => cdp.onMessage(e.data)
  }
  const version = await Promise.race([cdp.send('Browser.getVersion', {}, undefined, 30000), exited.then((e) => { throw new Error('browser exited before answering: ' + JSON.stringify(e) + ' ' + stderr.trim().split('\n').slice(-2).join(' | ')) })])
  return { child, cdp, version, profile, args: a, exited, startedAt, readyAt: now(), stderr: () => stderr, exe }
}
async function closeBrowser(b, ms = 10000) {
  await b.cdp.send('Browser.close', {}, undefined, 5000).catch(() => {})
  const r = await Promise.race([b.exited, sleep(ms).then(() => null)])
  if (!r) b.child.kill('SIGKILL')
  return r
}

// ---------- the engine: attach before request (design spec, "Attach before request") ----------
const pickResp = (r) => ({ status: r.status, ip: r.remoteIPAddress, port: r.remotePort, fromSW: r.fromServiceWorker || undefined, swSource: r.serviceWorkerResponseSource, fromDisk: r.fromDiskCache || undefined, fromPrefetch: r.fromPrefetchCache || undefined, protocol: r.protocol })
async function engine(cdp, o = {}) {
  const E = { sessions: new Map(), events: [], seq: 0, inflight: new Map() }
  const enableParams = { ...BUFFERS, ...(o.durable === 'enable' ? { enableDurableMessages: true } : {}) }
  E.bySession = (n) => E.events.filter((e) => e.s === n)
  cdp.handlers.push((m) => {
    if (!m.method) return
    const s = m.sessionId ? E.sessions.get(m.sessionId) : null
    const p = m.params || {}
    const rec = { i: E.seq++, t: now(), s: s ? s.n : 'browser', m: m.method }
    if (m.method.startsWith('Network.')) {
      rec.id = p.requestId
      if (p.request) { rec.url = p.request.url; rec.method = p.request.method }
      if (p.type) rec.type = p.type
      if (p.response) rec.resp = pickResp(p.response)
      if (p.redirectResponse) rec.redirect = pickResp(p.redirectResponse)
      if (p.errorText) rec.err = p.errorText
      if (p.loaderId) rec.loader = p.loaderId
      const key = (s ? s.n : 'b') + ':' + p.requestId
      if (m.method === 'Network.requestWillBeSent') E.inflight.set(key, now())
      if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') E.inflight.delete(key)
      if (m.method === 'Network.loadingFinished' && o.onFinished) o.onFinished(s, p)
    }
    if (m.method.startsWith('Target.')) {
      const ti = p.targetInfo || {}
      Object.assign(rec, { target: ti.targetId || p.targetId, type: ti.type, subtype: ti.subtype, url: ti.url, opener: ti.openerId, ctx: ti.browserContextId, waiting: p.waitingForDebugger })
    }
    if (m.method.startsWith('Page.')) { rec.url = (p.frame && p.frame.url) || p.url; rec.reasons = p.notRestoredExplanations && p.notRestoredExplanations.map((x) => x.reason) }
    if (m.method.startsWith('Inspector.')) rec.reason = p.reason
    if (m.method.startsWith('Preload.')) rec.preload = { status: p.status, final: p.prerenderStatus || p.prefetchStatus, url: (p.key && p.key.url) || p.prefetchUrl || p.url, action: p.key && p.key.action, mojo: p.disallowedMojoInterface }
    E.events.push(rec)
    if (m.method === 'Target.attachedToTarget') onAttach(m)
    if (m.method === 'Target.detachedFromTarget') { const d = E.sessions.get(p.sessionId); if (d) d.detachedAt = now() }
  })
  async function onAttach(m) {
    const { sessionId, targetInfo, waitingForDebugger } = m.params
    const parent = m.sessionId ? E.sessions.get(m.sessionId) : null
    const s = { n: E.sessions.size, sessionId, targetId: targetInfo.targetId, type: targetInfo.type, subtype: targetInfo.subtype, url: targetInfo.url, ctx: targetInfo.browserContextId, opener: targetInfo.openerId, parent: parent ? parent.n : null, waiting: waitingForDebugger, attachedAt: now(), steps: [] }
    E.sessions.set(sessionId, s)
    s.recorded = ['page', 'iframe', 'worker', 'shared_worker', 'service_worker'].includes(s.type) && !/^(devtools|chrome|chrome-extension|chrome-untrusted):/.test(s.url)
    if (s.recorded && (o.resume || opt('resume', 'await')) === 'pipeline' && waitingForDebugger) {
      // Send every setup command and the resume back to back, then wait for all of them.
      const t = now()
      const sends = [['Network.enable', enableParams], ['Network.setCacheDisabled', { cacheDisabled: true }], ...(s.type === 'page' || s.type === 'iframe' ? [['Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }]] : []), ['Runtime.runIfWaitingForDebugger', {}]]
        .map(([method, params]) => cdp.send(method, params, sessionId, o.enableTimeout || 20000).then(() => s.steps.push(method + ' ' + (now() - t) + 'ms'), (e) => s.steps.push(method + ' ' + short(e))))
      await Promise.all(sends)
      s.resumedAt = now(); s.ready = true
      return
    }
    try {
      if (s.recorded) {
        const t = now()
        await cdp.send('Network.enable', enableParams, sessionId, o.enableTimeout || 20000).finally(() => { s.enableMs = now() - t }); s.steps.push('Network.enable')
        if (o.durable === 'configure') { await cdp.send('Network.configureDurableMessages', BUFFERS, sessionId); s.steps.push('Network.configureDurableMessages') }
        if (o.cacheDisabled !== false) { await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, sessionId); s.steps.push('Network.setCacheDisabled') }
        if (s.type === 'page' || s.type === 'iframe') { await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId); s.steps.push('Target.setAutoAttach') }
        if (o.onAttach) await o.onAttach(s)
      }
    } catch (e) { s.error = short(e) }
    if (waitingForDebugger) { await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch((e) => { s.resumeError = short(e) }); s.resumedAt = now() }
    s.ready = true
  }
  await cdp.send('Target.setDiscoverTargets', { discover: true })
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
  E.session = async (pred, ms = 10000) => { for (let i = 0; i < ms / 50; i++) { const s = [...E.sessions.values()].find((x) => pred(x) && x.ready); if (s) return s; await sleep(50) } return null }
  E.tab = () => E.session((s) => s.type === 'page' && s.recorded)
  E.newTab = async (url = 'about:blank', extra = {}) => { const { targetId } = await cdp.send('Target.createTarget', { url, ...extra }); return E.session((s) => s.targetId === targetId) }
  E.idle = async (quietMs = 700, maxMs = 15000) => {
    const start = now(); let quietSince = now()
    // A request with no end event for 10 seconds (a long poll, a detached target) stops counting.
    const busy = () => [...E.inflight.values()].some((t) => now() - t < 10000)
    while (now() - start < maxMs) { if (busy()) quietSince = now(); else if (now() - quietSince >= quietMs) return true; await sleep(50) }
    return false
  }
  E.navigate = async (s, url) => { const r = await cdp.send('Page.navigate', { url }, s.sessionId); await E.idle(); return r }
  E.evalMain = async (s, expression, extra = {}) => {
    const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...extra }, s.sessionId)
    if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 200))
    return r.result.value
  }
  E.evalIso = async (s, expression) => {
    const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: s.targetId, worldName: 'probe' }, s.sessionId)
    const r = await cdp.send('Runtime.evaluate', { expression, contextId: executionContextId, awaitPromise: true, returnByValue: true }, s.sessionId)
    if (r.exceptionDetails) throw new Error('isolated exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 200))
    return r.result.value
  }
  E.click = (s, id) => E.evalMain(s, `document.getElementById(${JSON.stringify(id)}).click()`, { userGesture: true })
  E.sessionList = () => [...E.sessions.values()].map(({ sessionId, ...rest }) => rest)
  E.requests = (filter) => E.events.filter((e) => e.m === 'Network.requestWillBeSent' && filter(e.url || ''))
  return E
}
// Which CDP session reported each request the fixture server logged.
function coverage(E, filter) {
  const served = serverLog.filter((l) => filter(l.url))
  const seen = E.events.filter((e) => e.m === 'Network.requestWillBeSent' && e.url && filter(new URL(e.url).pathname + new URL(e.url).search))
  return {
    served: served.map((l) => l.host + l.url),
    reported: seen.map((e) => ({ url: e.url.replace(A, 'A').replace(B, 'B'), session: e.s, type: e.type })),
    servedNotReported: served.filter((l) => !seen.some((e) => e.url.endsWith(l.url) && e.url.includes(l.host))).map((l) => l.host + l.url)
  }
}

// ---------- helpers outside CDP: processes, sockets, X display, files ----------
function procs(profile) {
  const out = []
  for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    // Chrome rewrites its process title, so match the whole command line as text.
    let cmd
    try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ') } catch { continue }
    if (!cmd.includes('--user-data-dir=' + profile + ' ') && !cmd.endsWith('--user-data-dir=' + profile)) continue
    let state = '?'
    try { state = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] } catch {}
    const type = (/--type=(\S+)/.exec(cmd) || [null, 'browser'])[1]
    out.push({ pid: Number(pid), type, state, pipe: cmd.includes('--remote-debugging-pipe') })
  }
  return out
}
function listeners(pids) {
  const inodes = new Set()
  for (const pid of pids) {
    let fds = []
    try { fds = fs.readdirSync(`/proc/${pid}/fd`) } catch {}
    for (const fd of fds) { try { const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`)); if (m) inodes.add(m[1]) } catch {} }
  }
  const tcp = []
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) for (const line of fs.readFileSync(f, 'utf8').split('\n').slice(1)) { const c = line.trim().split(/\s+/); if (c.length > 9 && c[3] === '0A' && inodes.has(c[9])) tcp.push(c[1]) }
  const unix = []
  for (const line of fs.readFileSync('/proc/net/unix', 'utf8').split('\n').slice(1)) { const c = line.trim().split(/\s+/); if (c.length >= 7 && c[3] === '00010000' && inodes.has(c[6])) unix.push(c[7] || '(unnamed)') }
  return { sockets: inodes.size, tcpListen: tcp, unixListen: unix }
}
const alive = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] !== 'Z' } catch { return false } }
const py = (code, args) => { const r = spawnSync('python3', ['-P', '-c', code, ...args], { encoding: 'utf8', timeout: 30000 }); return r.status === 0 ? r.stdout.trim() : 'python error: ' + (r.stderr || '').slice(-300) }
const XSHOT = `import sys\nfrom PIL import ImageGrab\nim = ImageGrab.grab(xdisplay=sys.argv[1])\nim.save(sys.argv[2])\nprint(im.size)`
const xshot = (name) => { const f = path.join(OUT, name + '.png'); return { file: f, size: py(XSHOT, [process.env.DISPLAY, f]) } }
const XKEYS = `import ctypes, sys, time
x = ctypes.cdll.LoadLibrary('libX11.so.6'); t = ctypes.cdll.LoadLibrary('libXtst.so.6')
x.XOpenDisplay.restype = ctypes.c_void_p; x.XOpenDisplay.argtypes = [ctypes.c_char_p]
x.XStringToKeysym.restype = ctypes.c_ulong; x.XStringToKeysym.argtypes = [ctypes.c_char_p]
x.XKeysymToKeycode.restype = ctypes.c_ubyte; x.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
t.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
t.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
t.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
x.XFlush.argtypes = [ctypes.c_void_p]
d = x.XOpenDisplay(sys.argv[1].encode())
for combo in sys.argv[2:]:
    if combo.startswith('click:'):
        a, b = map(int, combo[6:].split(',')); t.XTestFakeMotionEvent(d, -1, a, b, 0); t.XTestFakeButtonEvent(d, 1, 1, 0); t.XTestFakeButtonEvent(d, 1, 0, 0)
    else:
        codes = [x.XKeysymToKeycode(d, x.XStringToKeysym(k.encode())) for k in combo.split('+')]
        for c in codes: t.XTestFakeKeyEvent(d, c, 1, 0)
        for c in reversed(codes): t.XTestFakeKeyEvent(d, c, 0, 0)
    x.XFlush(d); time.sleep(0.4)
print('sent', len(sys.argv) - 2)`
const xkeys = (...combos) => py(XKEYS, [process.env.DISPLAY, ...combos])
const IMG = `import sys, json
from PIL import Image
out = {}
for f in sys.argv[1:]:
    im = Image.open(f).convert('RGB'); c = im.getcolors(1 << 22)
    out[f.split('/')[-1]] = {'size': im.size, 'distinctColors': len(c) if c else 'many', 'extrema': im.getextrema()}
print(json.dumps(out))`
const PDF = `import sys, json
from pypdf import PdfReader
r = PdfReader(sys.argv[1])
print(json.dumps({'pages': len(r.pages), 'text': r.pages[0].extract_text()[:80], 'mediabox': [float(v) for v in r.pages[0].mediabox], 'images': len(r.pages[0].images)}))`
function cookieRows(profile) {
  for (const rel of ['Default/Cookies', 'Default/Network/Cookies']) {
    const f = path.join(profile, rel)
    if (!fs.existsSync(f)) continue
    const copy = path.join(os.tmpdir(), 'p1828-cookies-' + process.pid + '.db')
    fs.copyFileSync(f, copy)
    return import('node:sqlite').then(({ DatabaseSync }) => {
      const db = new DatabaseSync(copy, { readOnly: true })
      const rows = db.prepare('SELECT host_key, name, is_persistent, has_expires, substr(encrypted_value, 1, 3) AS prefix, length(encrypted_value) AS len, length(value) AS plainLen FROM cookies').all()
      db.close(); fs.rmSync(copy)
      return { file: rel, rows: rows.map((r) => ({ ...r, prefix: Buffer.from(r.prefix).toString('latin1') })) }
    })
  }
  return Promise.resolve({ file: null, rows: [] })
}
const ICE = `(async () => { const cands = []; try { const pc = new RTCPeerConnection({ iceServers: [] }); pc.createDataChannel('x')
  await new Promise(async (resolve) => { pc.onicecandidate = (e) => { if (e.candidate) cands.push(e.candidate.candidate); else resolve() }; await pc.setLocalDescription(await pc.createOffer()); setTimeout(resolve, 3000) }); pc.close() } catch (e) { cands.push('error:' + e) } return cands })()`
// Candidate strings carry the host's addresses; keep only their shape.
const iceShape = (cands) => cands.map((c) => { if (c.startsWith('error:')) return c; const f = c.split(' '); return `${f[2]} ${f[7]} ${/\.local$/.test(f[4]) ? 'mdns-name' : f[4].includes(':') ? 'ipv6' : 'ipv4'}` })

// ---------- the scroll scripts, copied from src/main/services/backgroundRenderer.ts:134-209 ----------
const SCROLL_HELPERS = `
  const setScrollTop = (el, y) => {
    if (el.scrollTo) el.scrollTo({ top: y, behavior: 'instant' })
    else el.scrollTop = y
  }
  const canScroll = (el) => {
    if (!el || el.scrollHeight <= el.clientHeight + 2) return false
    const prev = el.scrollTop
    setScrollTop(el, prev + 1)
    const moved = el.scrollTop !== prev
    setScrollTop(el, prev)
    return moved
  }
  const doc = document.scrollingElement || document.documentElement || document.body
  const pickRoot = () => {
    if (canScroll(doc)) return doc
    let best = null
    let bestGain = 0
    const minHeight = Math.max((window.innerHeight || 0) / 2, 150)
    for (const el of document.querySelectorAll('body *')) {
      const gain = el.scrollHeight - el.clientHeight
      if (gain > bestGain && el.clientHeight >= minHeight && canScroll(el)) {
        best = el
        bestGain = gain
      }
    }
    return best
  }
`
const SCROLL_UNLOCK_SCRIPT = `(() => {
${SCROLL_HELPERS}
if (pickRoot()) return null
if (!doc || doc.scrollHeight <= doc.clientHeight + 2) return null
const prior = []
for (const el of [document.documentElement, document.body]) {
prior.push(el ? el.style.overflow : '')
if (el) el.style.overflow = 'visible'
}
return prior
})()`
const SCROLL_STEP_SCRIPT = `(() => {
${SCROLL_HELPERS}
const root = pickRoot()
if (!root) return null
const viewportHeight = Math.max(root.clientHeight || 0, window.innerHeight || 0, 1)
const maxY = Math.max(0, root.scrollHeight - viewportHeight)
setScrollTop(root, Math.min(maxY, root.scrollTop + viewportHeight))
return { y: root.scrollTop, height: root.scrollHeight, viewportHeight }
})()`
function scrollResetScript(priorOverflow) {
  return `(() => {
${SCROLL_HELPERS}
const root = pickRoot()
if (root) setScrollTop(root, 0)
window.scrollTo(0, 0)
const prior = ${JSON.stringify(priorOverflow)}
if (prior) {
const els = [document.documentElement, document.body]
for (let i = 0; i < els.length; i++) {
if (els[i]) els[i].style.overflow = prior[i] ?? ''
}
}
})()`
}
// The loop of scrollToLoadLazyContent (backgroundRenderer.ts:215-262), driven over CDP.
async function scrollOverCdp(run, withUnlock) {
  const prior = withUnlock ? await run(SCROLL_UNLOCK_SCRIPT) : null
  const steps = []
  let stalls = 0, lastHeight = 0, lastY = -1
  const deadline = now() + 20000
  while (now() < deadline) {
    const st = await run(SCROLL_STEP_SCRIPT)
    steps.push(st)
    if (!st) break
    await sleep(500)
    const atBottom = st.y + st.viewportHeight >= st.height - 2
    const noGrowth = st.height <= lastHeight
    if ((atBottom && noGrowth) || (noGrowth && st.y <= lastY + 1)) { if (++stalls >= 3) break } else stalls = 0
    lastHeight = st.height; lastY = st.y
  }
  await run(scrollResetScript(prior))
  await sleep(500)
  return { prior, steps: steps.length, last: steps[steps.length - 1] }
}

// ---------- configurations ----------
const CONFIGS = {}

// P7, P19: the pipe itself, listening sockets, files in the profile, banners.
CONFIGS.pipe = async () => {
  const b = await launch()
  const E = await engine(b.cdp)
  const first = await E.tab()
  const out = { version: b.version, exe: b.exe, realExe: fs.realpathSync(b.exe), args: b.args, readyMs: b.readyAt - b.startedAt }
  out.firstTab = first && { attachedBy: 'auto-attach', waiting: first.waiting, url: first.url }
  await E.navigate(first, A + '/facts.html')
  out.webdriver = await E.evalMain(first, 'navigator.webdriver')
  await sleep(3000)
  out.screenshot = xshot(`banners-${BTAG}`)
  const ps = procs(b.profile)
  out.processes = ps.map((p) => p.type)
  // What reached the binary after any launcher: the executable and argv of each process without --type.
  out.browserProcesses = ps.filter((p) => p.type === 'browser').map((p) => ({ exe: fs.readlinkSync(`/proc/${p.pid}/exe`), argv: fs.readFileSync(`/proc/${p.pid}/cmdline`, 'utf8').split('\0').filter(Boolean) }))
  out.sockets = listeners(ps.map((p) => p.pid))
  out.profileFiles = ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie'].map((f) => [f, fs.existsSync(path.join(b.profile, f)) || (() => { try { fs.lstatSync(path.join(b.profile, f)); return 'symlink' } catch { return false } })()])
  out.sessions = E.sessionList()
  out.exit = await closeBrowser(b)
  out.proxyLog = proxyLog
  return out
}

// P3: page-observable facts per engine variant, each on a fresh tab. Two controls test the
// detector candidates: Runtime.enable sent after the first read, and a network-only tab last.
CONFIGS['page-reads'] = async () => {
  const b = await launch()
  const E = await engine(b.cdp)
  const warm = await E.tab()
  await E.navigate(warm, A + '/facts.html?warm-up=1') // the first load of an origin also fetches /favicon.ico
  await sleep(3000)
  const out = { version: b.version, variants: {} }
  const variants = ['network-only', 'page-enable', 'isolated-read', 'scroll-isolated', 'scroll-main', 'unlock-hidden-isolated', 'unlock-clip-isolated', 'runtime-enable', 'runtime-enable-late', 'network-only-last']
  for (const v of variants) {
    const s = await E.newTab()
    const r = { setup: [] }
    if (v === 'page-enable') { await b.cdp.send('Page.enable', {}, s.sessionId); r.setup.push('Page.enable') }
    if (v === 'runtime-enable') { await b.cdp.send('Runtime.enable', {}, s.sessionId); r.setup.push('Runtime.enable') }
    const fromEvent = E.events.length
    const logMark = serverLog.length
    await E.navigate(s, A + '/facts.html?detect=' + v + (v.startsWith('unlock-') ? '&lock=' + v.split('-')[1] : ''))
    await sleep(1500)
    const before = await E.evalMain(s, 'JSON.parse(JSON.stringify(window.__facts()))')
    r.actAt = now()
    if (v === 'runtime-enable-late') { await b.cdp.send('Runtime.enable', {}, s.sessionId); r.setup.push('Runtime.enable after the first read') }
    if (v === 'isolated-read') r.isolated = await E.evalIso(s, '({ visibility: document.visibilityState, hasFocus: document.hasFocus(), textLength: document.body.innerText.length })')
    if (v === 'scroll-isolated' || v.startsWith('unlock-')) r.scroll = await scrollOverCdp((x) => E.evalIso(s, x), v.startsWith('unlock-'))
    if (v === 'scroll-main') r.scroll = await scrollOverCdp((x) => E.evalMain(s, x), true)
    r.actDoneAt = now()
    await sleep(1000)
    const after = await E.evalMain(s, 'JSON.parse(JSON.stringify(window.__facts()))')
    r.before = before
    r.after = after
    r.pageEvents = E.events.slice(fromEvent).filter((e) => e.s === s.n && e.m.startsWith('Page.')).map((e) => e.m)
    r.lazyRequests = serverLog.slice(logMark).filter((l) => l.url === '/lazy.png').length
    out.variants[v] = r
    await b.cdp.send('Target.closeTarget', { targetId: s.targetId })
    await sleep(300)
    // A reading that reached the server within 200 ms of the step's end may have started during it.
    r.detector = beacons.filter((x) => x.tab === v).map(({ tab, ...x }) => ({ ...x, phase: x.t <= r.actAt ? 'before' : x.t >= r.actDoneAt + 200 ? 'after' : 'during' }))
  }
  // A candidate passes its control when every positive reading lies on one side of every negative one.
  const vals = (v, k, ph) => out.variants[v].detector.filter((x) => !ph || x.phase === ph).map((x) => x[k])
  const span = (xs) => (xs.length ? [Math.min(...xs), Math.max(...xs), xs.length] : null)
  out.detectors = Object.fromEntries(['bigStringMs', 'smallStringMs', 'prepareStackTrace', 'messageGetter', 'proxyTraps', 'protoProxyTraps', 'tableGetter'].map((k) => {
    const neg = [...vals('network-only', k), ...vals('network-only-last', k), ...vals('runtime-enable-late', k, 'before')]
    const pos = [...vals('runtime-enable', k), ...vals('runtime-enable-late', k, 'after')]
    const separates = pos.length > 0 && neg.length > 0 && (pos.every((x) => x > Math.max(...neg)) || pos.every((x) => x < Math.min(...neg)))
    return [k, { controlSeparates: separates, negative: span(neg), positive: span(pos), byVariant: Object.fromEntries(variants.map((v) => [v, Object.fromEntries(['before', 'during', 'after'].map((ph) => [ph, span(vals(v, k, ph))]))])) }]
  }))
  // A commit signal without the Page domain: Target.targetInfoChanged against the network events.
  const s = await E.newTab()
  const mark = E.events.length
  await E.navigate(s, A + '/facts.html?commit=1')
  await E.evalMain(s, "history.pushState({}, '', '/facts.html?pushed=1')")
  await sleep(500)
  await b.cdp.send('Page.navigate', { url: A + '/no-content' }, s.sessionId)
  await sleep(1500)
  out.commitSignal = E.events.slice(mark).filter((e) => (e.s === s.n && (e.type === 'Document' || e.m === 'Network.loadingFinished')) || (e.m === 'Target.targetInfoChanged' && e.target === s.targetId))
    .map((e) => ({ i: e.i, m: e.m, url: e.url && e.url.replace(A, 'A'), type: e.type, status: e.resp && e.resp.status }))
  out.exit = await closeBrowser(b)
  return out
}

// P1, P2, P24 (launched side): screenshot in front and behind, MHTML, then PDF last.
CONFIGS.artifacts = async () => {
  const b = await launch()
  const E = await engine(b.cdp)
  const s = await E.tab()
  const out = { version: b.version }
  await E.navigate(s, A + '/facts.html')
  await sleep(1000)
  const win = async () => (await b.cdp.send('Browser.getWindowForTarget', { targetId: s.targetId })).bounds
  out.windowBefore = await win()
  const f0 = await E.evalMain(s, 'JSON.parse(JSON.stringify(window.__facts()))')
  const metrics = await b.cdp.send('Page.getLayoutMetrics', {}, s.sessionId)
  const { width, height } = metrics.cssContentSize
  const shot = await b.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } }, s.sessionId)
  fs.writeFileSync(path.join(OUT, `shot-front-${BTAG}.png`), Buffer.from(shot.data, 'base64'))
  await sleep(500)
  const f1 = await E.evalMain(s, 'JSON.parse(JSON.stringify(window.__facts()))')
  out.windowAfter = await win()
  out.frontCapture = { contentSize: [width, height], logBefore: f0.log, logAfter: f1.log, innerBefore: f0.inner, innerAfter: f1.inner }
  // A tab that is not in front.
  const front = await E.newTab(A + '/popup.html?front=1')
  await E.idle()
  await sleep(1000)
  const vis = await E.evalMain(s, 'document.visibilityState')
  const t = now()
  for (const beyond of [false, true]) {
    try {
      const r = await b.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: beyond }, s.sessionId, 15000)
      fs.writeFileSync(path.join(OUT, `shot-back-${beyond}-${BTAG}.png`), Buffer.from(r.data, 'base64'))
      out['back' + beyond] = { ok: true, ms: now() - t, bytes: r.data.length }
    } catch (e) { out['back' + beyond] = { ok: false, ms: now() - t, error: short(e) } }
  }
  out.backTab = { visibilityBefore: vis, log: (await E.evalMain(s, 'JSON.parse(JSON.stringify(window.__log))')) }
  await b.cdp.send('Target.closeTarget', { targetId: front.targetId })
  await sleep(1000)
  out.images = py(IMG, fs.readdirSync(OUT).filter((f) => f.startsWith('shot-') && f.endsWith(`-${BTAG}.png`)).map((f) => path.join(OUT, f)))
  // MHTML of the equivalence page, with fixed ports so the Electron run can be compared.
  const m = await E.newTab()
  await E.navigate(m, A + '/mhtml.html')
  await sleep(1000)
  try { const r = await b.cdp.send('Page.captureSnapshot', { format: 'mhtml' }, m.sessionId); fs.writeFileSync(path.join(OUT, `mhtml-${BTAG}.mhtml`), r.data); out.mhtml = { ok: true, chars: r.data.length } } catch (e) { out.mhtml = { ok: false, error: short(e) } }
  // PDF last, on the facts tab, after bringing it to the front.
  await b.cdp.send('Target.activateTarget', { targetId: s.targetId })
  await sleep(500)
  const beforePdf = serverLog.length
  try {
    const r = await b.cdp.send('Page.printToPDF', { printBackground: true }, s.sessionId, 30000)
    const f = path.join(OUT, `pdf-${BTAG}.pdf`)
    fs.writeFileSync(f, Buffer.from(r.data, 'base64'))
    out.pdf = { ok: true, bytes: Buffer.from(r.data, 'base64').length, parsed: py(PDF, [f]) }
  } catch (e) { out.pdf = { ok: false, error: short(e) } }
  await sleep(500)
  out.pdfPage = { print: (await E.evalMain(s, 'JSON.parse(JSON.stringify(window.__log))')).print, mq: (await E.evalMain(s, 'window.__log.mq')), requestsDuringPdf: serverLog.slice(beforePdf).map((l) => l.url) }
  out.exit = await closeBrowser(b)
  return out
}

// P4: new tabs, popups, cross-site navigation, and bodies across it with and without durable messages.
CONFIGS.popups = async () => {
  const durable = VARIANT || 'none'
  const b = await launch()
  const E = await engine(b.cdp, { durable })
  const s = await E.tab()
  const out = { version: b.version, durable }
  await E.navigate(s, A + '/links.html')
  const opened = async (label, act, urlPart) => {
    const before = E.sessions.size
    await act()
    const t = await E.session((x) => x.n >= before && x.type === 'page', 8000)
    await E.idle()
    const doc = t && E.events.find((e) => e.s === t.n && e.m === 'Network.requestWillBeSent' && (e.url || '').includes(urlPart))
    return { label, attached: Boolean(t), waiting: t && t.waiting, opener: t && t.opener === s.targetId, documentOnOwnSession: Boolean(doc), firstRequestOnSession: t && (E.events.find((e) => e.s === t.n && e.m === 'Network.requestWillBeSent') || {}).url, onOpenerSession: E.events.some((e) => e.s === s.n && (e.url || '').includes(urlPart)), coverage: coverage(E, (u) => u.includes(urlPart)) }
  }
  out.newTabs = [
    await opened('target=_blank link', () => E.click(s, 'blank'), 'via=blank'),
    await opened('window.open', () => E.evalMain(s, "void window.open('/popup.html?via=open')", { userGesture: true }), 'via=open'),
    await opened('Target.createTarget', () => b.cdp.send('Target.createTarget', { url: A + '/popup.html?via=create' }), 'via=create')
  ]
  // Cross-site, renderer-initiated (link) and browser-initiated (Page.navigate).
  const xs = async (label, act, urlPart) => {
    const mark = E.events.length
    await act()
    await E.idle()
    await sleep(500)
    const ev = E.events.slice(mark)
    return { label, detached: ev.filter((e) => e.m === 'Target.detachedFromTarget').length, sameTarget: (await b.cdp.send('Target.getTargetInfo', { targetId: s.targetId }).catch(() => null)) !== null, sessionStillAttached: !s.detachedAt, documentOnSession: ev.some((e) => e.s === s.n && e.m === 'Network.requestWillBeSent' && (e.url || '').includes(urlPart)), subresourcesOnSession: ev.filter((e) => e.s === s.n && e.m === 'Network.requestWillBeSent').map((e) => e.url.replace(A, 'A').replace(B, 'B')), coverage: coverage(E, (u) => u.includes(urlPart) || u.includes('xs-end')) }
  }
  out.crossSite = [
    await xs('link click A to B', () => E.click(s, 'xs'), 'xs-end.html?via=link'),
    await xs('Page.navigate B to A', () => b.cdp.send('Page.navigate', { url: A + '/xs-same.html?via=navigate' }, s.sessionId), 'via=navigate')
  ]
  // Bodies after a navigation: fetch the previous document's bodies once the next one has loaded.
  out.bodies = []
  for (const [label, to] of [['cross-site', 'xs'], ['same-site', 'same']]) {
    const tag = label + '-' + durable
    await E.navigate(s, A + '/xs-start.html?' + tag)
    await sleep(500)
    const ids = E.events.filter((e) => e.s === s.n && e.m === 'Network.loadingFinished' && E.events.some((r) => r.id === e.id && r.m === 'Network.requestWillBeSent' && (r.url || '').includes(tag))).map((e) => e.id)
    const atLoad = []
    for (const id of ids) atLoad.push(await b.cdp.send('Network.getResponseBody', { requestId: id }, s.sessionId).then((r) => r.body.length, (e) => short(e)))
    await E.click(s, to)
    await E.idle()
    await sleep(1000)
    const afterNav = []
    for (const id of ids) afterNav.push(await b.cdp.send('Network.getResponseBody', { requestId: id }, s.sessionId).then((r) => r.body.length, (e) => short(e)))
    out.bodies.push({ label, requests: ids.length, atLoad, afterNav })
  }
  out.sessions = E.sessionList()
  out.exit = await closeBrowser(b)
  return out
}

// P4 follow-up: every way a page or the Operator opens a tab, with the setup awaited or pipelined.
CONFIGS.newtabs = async () => {
  const resume = VARIANT || 'await'
  const b = await launch()
  const E = await engine(b.cdp, { resume, enableTimeout: 15000 })
  const s = await E.tab()
  await E.navigate(s, A + '/newtabs.html')
  const out = { version: b.version, resume, runs: [] }
  const mouse = async (id, button, modifiers) => {
    const r = await E.evalMain(s, `(() => { const b = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: b.x + 5, y: b.y + 5 } })()`)
    for (const type of ['mousePressed', 'mouseReleased']) await b.cdp.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button, buttons: button === 'middle' ? 4 : 1, clickCount: 1, modifiers }, s.sessionId)
  }
  const actions = [
    ['target=_blank link', () => E.click(s, 'blank'), 'via=blank'],
    ['target=_blank rel=opener link', () => E.click(s, 'blank-opener'), 'via=blank-opener'],
    ['ctrl-click (Input domain)', () => mouse('ctrl', 'left', 2), 'via=ctrl-click'],
    ['middle-click (Input domain)', () => mouse('middle', 'middle', 0), 'via=middle-click'],
    ['window.open', () => E.evalMain(s, "void window.open('/popup.html?via=open')", { userGesture: true }), 'via=open'],
    ['window.open noopener', () => E.evalMain(s, "void window.open('/popup.html?via=open-noopener', '_blank', 'noopener')", { userGesture: true }), 'via=open-noopener'],
    ['Target.createTarget with URL', () => b.cdp.send('Target.createTarget', { url: A + '/popup.html?via=create' }), 'via=create'],
    ['Target.createTarget then Page.navigate', async () => { const t = await E.newTab(); await b.cdp.send('Page.navigate', { url: A + '/popup.html?via=create-navigate' }, t.sessionId) }, 'via=create-navigate']
  ]
  for (const [label, act, part] of actions) {
    const before = E.sessions.size
    await b.cdp.send('Target.activateTarget', { targetId: s.targetId })
    await sleep(300)
    await act()
    await sleep(17000 * (resume === 'await' ? 1 : 0) + 3000)
    await E.idle()
    const t = [...E.sessions.values()].find((x) => x.n >= before && x.type === 'page')
    const served = serverLog.filter((l) => l.url.includes(part)).length
    const reported = t ? E.events.filter((e) => e.s === t.n && e.m === 'Network.requestWillBeSent' && (e.url || '').includes(part)).length : 0
    const anywhere = E.events.filter((e) => (e.url || '').includes(part) && e.m.startsWith('Network.')).map((e) => e.s + ' ' + e.m)
    const firstOnTab = t && E.events.find((e) => e.s === t.n && e.m === 'Network.requestWillBeSent')
    out.runs.push({ label, attached: Boolean(t), waiting: t && t.waiting, opener: t && Boolean(t.opener), urlAtAttach: t && t.url.replace(A, 'A'), enableMs: t && t.enableMs, steps: t && t.steps, error: t && t.error, resumedAfterMs: t && t.resumedAt && t.resumedAt - t.attachedAt, served, reportedOnOwnSession: reported, reportedAnywhere: anywhere, firstRequestOnTab: firstOnTab && firstOnTab.url.replace(A, 'A') })
  }
  out.exit = await closeBrowser(b)
  return out
}

// P5: out-of-process iframes and workers.
CONFIGS.frames = async () => {
  const b = await launch()
  const E = await engine(b.cdp)
  const s = await E.tab()
  await E.navigate(s, A + '/frames.html')
  await sleep(2000)
  await E.idle()
  return { version: b.version, sessions: E.sessionList(), coverage: coverage(E, (u) => /from-|frame-|worker/.test(u)), exit: await closeBrowser(b) }
}

// P9: a page under a service worker.
CONFIGS.sw = async () => {
  const b = await launch()
  const E = await engine(b.cdp)
  const s = await E.tab()
  await E.navigate(s, A + '/sw/page.html?first')
  const first = await E.evalMain(s, 'window.__sw')
  await E.idle()
  const mark = E.events.length
  const logMark = serverLog.length
  await E.navigate(s, A + '/sw/page.html?second')
  const second = await E.evalMain(s, 'window.__sw')
  await E.idle()
  await sleep(500)
  const ev = E.events.slice(mark).filter((e) => e.m === 'Network.requestWillBeSent' || e.m === 'Network.responseReceived')
  const bodies = {}
  for (const e of ev.filter((x) => x.m === 'Network.responseReceived' && x.s === s.n)) bodies[e.id] = await b.cdp.send('Network.getResponseBody', { requestId: e.id }, s.sessionId).then((r) => r.body.length, (er) => short(er))
  return { version: b.version, first, second, coverage: coverage(E, (u) => u.startsWith('/sw/')), sessions: E.sessionList(), secondLoadEvents: ev.map((e) => ({ s: e.s, m: e.m, id: e.id, url: e.url && e.url.replace(A, 'A'), type: e.type, resp: e.resp })), bodies, serverDuringSecond: serverLog.slice(logMark).map((l) => l.url), exit: await closeBrowser(b) }
}

// P10: back-forward cache with and without the cache disabled, and speculative loads.
CONFIGS.bfcache = async () => {
  const out = { runs: [] }
  for (const cacheDisabled of [true, false]) {
    for (const to of ['same', 'xs']) {
      const b = await launch()
      const E = await engine(b.cdp, { cacheDisabled })
      const s = await E.tab()
      out.version = b.version
      await E.navigate(s, A + '/bf/a.html')
      await E.click(s, to)
      await E.idle()
      await sleep(500)
      const mark = E.events.length
      const logMark = serverLog.length
      await E.evalMain(s, 'history.back()')
      await sleep(2000)
      await E.idle()
      const page = await E.evalMain(s, '({ ps: window.__ps, type: performance.getEntriesByType("navigation")[0].type, nrr: JSON.stringify(performance.getEntriesByType("navigation")[0].notRestoredReasons || null).slice(0, 400) })')
      out.runs.push({ cacheDisabled, to, page, targetEventsAfterBack: E.events.slice(mark).filter((e) => e.target === s.targetId).map((e) => e.m + ' ' + (e.url || '').replace(A, 'A')), requestsOnTabAfterBack: E.events.slice(mark).filter((e) => e.s === s.n && e.m === 'Network.requestWillBeSent').map((e) => e.url.replace(A, 'A')), otherEvents: E.events.slice(mark).filter((e) => e.s === s.n).map((e) => e.m), serverAfterBack: serverLog.slice(logMark).map((l) => l.host + l.url) })
      await closeBrowser(b)
    }
  }
  return out
}
CONFIGS.speculation = async () => {
  const b = await launch()
  const E = await engine(b.cdp, { cacheDisabled: !VARIANT.includes('cache-on') })
  const s = await E.tab()
  if (VARIANT.includes('diag')) await b.cdp.send('Preload.enable', {}, s.sessionId)
  await E.navigate(s, A + '/spec/start.html')
  await sleep(4000)
  await E.idle()
  const out = { version: b.version }
  out.targetsAfterRules = (await b.cdp.send('Target.getTargets')).targetInfos.map((t) => ({ type: t.type, subtype: t.subtype, url: t.url.replace(A, 'A'), attached: t.attached }))
  out.sessionsAfterRules = E.sessionList()
  out.serverBeforeClick = serverLog.filter((l) => l.url.startsWith('/spec/')).map((l) => ({ url: l.url, purpose: l.purpose }))
  out.eventsBeforeClick = E.events.filter((e) => (e.url || '').includes('/spec/')).map((e) => ({ s: e.s, m: e.m, url: e.url.replace(A, 'A'), type: e.type, subtype: e.subtype, resp: e.resp }))
  for (const id of ['next']) {
    const mark = E.events.length
    const logMark = serverLog.length
    await E.click(s, id)
    await sleep(2000)
    await E.idle()
    out['after_' + id] = { events: E.events.slice(mark).map((e) => ({ s: e.s, m: e.m, url: e.url && e.url.replace(A, 'A'), type: e.type, subtype: e.subtype, target: e.target === s.targetId ? 'tab' : e.target ? 'other' : undefined, resp: e.resp })), server: serverLog.slice(logMark).map((l) => l.url) }
    out.activation = await E.evalMain(s, 'window.__act ? window.__act() : null').catch((e) => short(e))
  }
  out.tabSessionAfter = E.sessionList().filter((x) => x.type === 'page')
  out.preload = E.events.filter((e) => e.preload).map((e) => ({ m: e.m, ...e.preload, url: e.preload.url && e.preload.url.replace(A, 'A') }))
  // Prefetch: navigate the tab back to the start page, wait for the prefetch, then follow it.
  await E.navigate(s, A + '/spec/start.html?again=1')
  await sleep(3000)
  const mark = E.events.length
  const logMark = serverLog.length
  await E.click(s, 'pf')
  await sleep(2000)
  out.after_pf = { events: E.events.slice(mark).filter((e) => e.m.startsWith('Network.')).map((e) => ({ s: e.s, m: e.m, url: e.url && e.url.replace(A, 'A'), resp: e.resp })), server: serverLog.slice(logMark).map((l) => ({ url: l.url, purpose: l.purpose })) }
  out.exit = await closeBrowser(b)
  return out
}

// P11: order of events across a tab's CDP sessions for a causal chain page -> frame -> worker.
CONFIGS.order = async () => {
  const b = await launch()
  const E = await engine(b.cdp)
  const s = await E.tab()
  await E.navigate(s, A + '/order/page.html')
  await sleep(1000)
  const N = 50
  await E.evalMain(s, `window.__run(${N})`)
  await sleep(1000)
  const chain = []
  for (let i = 0; i < N; i++) for (const k of ['p', 'f', 'w']) chain.push(`/order/${k}?i=${i}`)
  const at = (m, u) => { const r = E.events.find((e) => e.m === 'Network.requestWillBeSent' && (e.url || '').endsWith(u)); if (!r) return null; if (m === 'Network.requestWillBeSent') return r; return E.events.find((e) => e.m === m && e.id === r.id && e.s === r.s) }
  const res = { version: b.version, steps: chain.length, sessionsBy: {}, serverOrderMatches: true, inversions: { rwsBeforePrevRws: 0, rwsBeforePrevResponse: 0, rwsBeforePrevFinished: 0 }, missing: 0 }
  const so = serverLog.filter((l) => l.url.startsWith('/order/') && l.url.includes('?i=')).map((l) => l.url)
  res.serverOrderMatches = JSON.stringify(so) === JSON.stringify(chain)
  for (let k = 0; k < chain.length; k++) {
    const rws = at('Network.requestWillBeSent', chain[k])
    if (!rws) { res.missing++; continue }
    res.sessionsBy[chain[k].split('?')[0]] = rws.s
    if (k === 0) continue
    const prev = at('Network.requestWillBeSent', chain[k - 1])
    const prevResp = at('Network.responseReceived', chain[k - 1])
    const prevFin = at('Network.loadingFinished', chain[k - 1])
    if (prev && rws.i < prev.i) res.inversions.rwsBeforePrevRws++
    if (prevResp && rws.i < prevResp.i) res.inversions.rwsBeforePrevResponse++
    if (prevFin && rws.i < prevFin.i) res.inversions.rwsBeforePrevFinished++
  }
  res.sessions = E.sessionList()
  res.exit = await closeBrowser(b)
  return res
}

// P12: what fetching every body costs the client process, and what survives to Capture time.
CONFIGS.bodies = async () => {
  const mode = opt('mode', 'eager') // none | eager | capture
  const durable = opt('durable', 'none') // none | enable | configure
  const sites = opt('sites', 'cross') // cross | same
  const fetched = { ok: 0, failed: 0, bytes: 0, ms: 0, errors: {}, mismatch: 0, mismatches: [] }
  let b
  const fetchBody = async (s, id, url) => {
    const t = performance.now()
    try {
      const r = await b.cdp.send('Network.getResponseBody', { requestId: id }, s.sessionId, 60000)
      const buf = Buffer.from(r.body, r.base64Encoded ? 'base64' : 'utf8')
      fetched.ok++; fetched.bytes += buf.length
      const want = url.includes('/load/r/') ? loadBody(url.replace(/^http:\/\/[^/]+/, ''), Number(new URL(url).searchParams.get('size'))) : null
      if (want && !buf.equals(want)) {
        fetched.mismatch++
        let at = 0
        while (at < Math.min(buf.length, want.length) && buf[at] === want[at]) at++
        // Is the body returned the payload of another request this run fetched?
        const other = [...urlOf.values()].find((u) => u.includes('/load/r/') && u !== url && loadBody(u.replace(/^http:\/\/[^/]+/, ''), Number(new URL(u).searchParams.get('size'))).equals(buf))
        fetched.mismatches.push({ url: url.replace(/^http:\/\/[^/]+/, ''), expectedBytes: want.length, gotBytes: buf.length, firstDifferenceAt: at, bodyOfAnotherRequest: other ? other.replace(/^http:\/\/[^/]+/, '') : null })
      }
      return true
    } catch (e) { fetched.failed++; const k = short(e).slice(0, 80); fetched.errors[k] = (fetched.errors[k] || 0) + 1; return false } finally { fetched.ms += performance.now() - t }
  }
  const urlOf = new Map()
  b = await launch()
  const E = await engine(b.cdp, { durable, onFinished: mode === 'eager' ? (s, p) => { if (s) fetchBody(s, p.requestId, urlOf.get(p.requestId) || '') } : null })
  b.cdp.handlers.unshift((m) => { if (m.method === 'Network.requestWillBeSent') urlOf.set(m.params.requestId, m.params.request.url) })
  const s = await E.tab()
  const eld = monitorEventLoopDelay({ resolution: 10 }); eld.enable()
  const cpu0 = process.cpuUsage(); const t0 = now(); const bytes0 = b.cdp.bytesIn; const msgs0 = b.cdp.msgsIn
  const perPage = []
  for (let n = 0; n < 15; n++) {
    const origin = sites === 'cross' && n % 2 ? B : A
    const mark = E.events.length
    await b.cdp.send('Page.navigate', { url: `${origin}/load/${n}.html` }, s.sessionId)
    await sleep(300)
    await E.evalMain(s, 'window.__done.then(() => true)').catch(() => false)
    await E.idle(500, 60000)
    if (mode === 'capture') {
      const ids = E.events.slice(mark).filter((e) => e.s === s.n && e.m === 'Network.loadingFinished').map((e) => e.id)
      const before = fetched.ok
      for (const id of ids) await fetchBody(s, id, urlOf.get(id) || '')
      perPage.push({ n, finished: ids.length, fetched: fetched.ok - before })
    }
  }
  while (b.cdp.pending.size) await sleep(50)
  const cpu = process.cpuUsage(cpu0); eld.disable()
  const out = { version: b.version, mode, durable, sites, electronMain: ELECTRON_MAIN, browsingMs: now() - t0, cpuMs: { user: Math.round(cpu.user / 1000), system: Math.round(cpu.system / 1000) }, eventLoopDelayMs: { p50: eld.percentile(50) / 1e6, p99: eld.percentile(99) / 1e6, max: eld.max / 1e6 }, pipe: { bytes: b.cdp.bytesIn - bytes0, messages: b.cdp.msgsIn - msgs0 }, served: serverLog.filter((l) => l.url.startsWith('/load/r/')).length, fetched, perPage }
  if (mode === 'capture') {
    // Retention: try every body of every page again at the end.
    const all = E.events.filter((e) => e.s === s.n && e.m === 'Network.loadingFinished').map((e) => e.id)
    const keep = { ok: 0, failed: 0 }
    for (const id of all) (await b.cdp.send('Network.getResponseBody', { requestId: id }, s.sessionId, 60000).then(() => true, () => false)) ? keep.ok++ : keep.failed++
    out.retainedAtEnd = keep
  }
  out.exit = await closeBrowser(b)
  return out
}

// P8: what happens to the browser when the pipe's other end goes away.
CONFIGS['p8-holder'] = async () => {
  const b = await launch()
  fs.writeFileSync(path.join(OUT, 'p8-holder.json'), JSON.stringify({ pid: b.child.pid, profile: b.profile }))
  if (VARIANT === 'exit') { await sleep(1500); process.exit(0) }
  if (VARIANT === 'close-pipe') { await sleep(1500); b.child.stdio[3].destroy(); b.child.stdio[4].destroy(); await sleep(20000); return { stillHere: true } }
  await sleep(60000)
  return {}
}
CONFIGS.p8 = async () => {
  const out = { runs: [] }
  for (const v of ['kill', 'exit', 'close-pipe']) {
    try { fs.rmSync(path.join(OUT, 'p8-holder.json')) } catch {}
    const holder = spawn(process.execPath, [SCRIPT, 'p8-holder', `--probe-variant=${v}`, `--probe-browser=${BROWSER}`, ...(has('guard') ? ['--probe-guard'] : [])], { stdio: 'ignore', env: process.env })
    let info
    for (let i = 0; i < 200 && !info; i++) { try { info = JSON.parse(fs.readFileSync(path.join(OUT, 'p8-holder.json'), 'utf8')) } catch { await sleep(100) } }
    await sleep(1000)
    if (v === 'kill') holder.kill('SIGKILL')
    const t = now()
    const holderGone = new Promise((r) => holder.on('exit', () => r(now() - t)))
    let goneAfter = null
    for (let i = 0; i < 200; i++) { if (!alive(info.pid)) { goneAfter = now() - t; break } await sleep(100) }
    const left = procs(info.profile).filter((p) => p.state !== 'Z')
    out.runs.push({ variant: v, browserExitedAfterMs: goneAfter, holderExitedAfterMs: await Promise.race([holderGone, sleep(100).then(() => 'still running')]), processesLeft: left.length })
    for (const p of left) try { process.kill(p.pid, 'SIGKILL') } catch {}
    holder.kill('SIGKILL')
  }
  // A restart from inside the browser: chrome://restart typed into the address bar.
  const b = await launch()
  const E = await engine(b.cdp)
  const s = await E.tab()
  await E.navigate(s, A + '/popup.html?before-restart=1')
  const pid0 = b.child.pid
  const t = now()
  await sleep(4000) // Chrome 150 here shows a "Can't update Chrome" bubble that takes the keyboard; Escape closes it
  const keys = ['Escape', 'click:500,500', 'Control_L+l', ...'chrome'.split(''), 'Shift_L+semicolon', 'slash', 'slash', ...'restart'.split(''), 'Return']
  const navP = Promise.resolve(xkeys(...keys))
  const typedAt = now()
  const seen = new Map()
  while (now() - typedAt < 6000) {
    for (const d of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
      let c; try { c = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' ') } catch { continue }
      if (c.includes(b.profile) && !seen.has(d)) seen.set(d, { firstSeenMs: now() - typedAt, type: (/--type=(\S+)/.exec(c) || [null, 'browser'])[1], pipe: c.includes('--remote-debugging-pipe') })
    }
    await sleep(25)
  }
  out.processesSeenAfterTyping = [...seen.entries()].filter(([pid]) => Number(pid) !== pid0).map(([, v]) => v)
  const snap = []
  for (const at of [2000, 6000, 12000]) {
    await sleep(Math.max(0, at - (now() - typedAt)))
    const all = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => { try { return fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').includes(b.profile) } catch { return false } })
    snap.push({ afterTypingMs: at, originalAlive: alive(pid0), pipeClosedAfterTypingMs: b.cdp.closedAt === null ? null : b.cdp.closedAt - typedAt, browsers: procs(b.profile).filter((p) => p.type === 'browser' && p.state !== 'Z'), anyProcessNamingProfile: all.length })
  }
  out.restartScreenshot = xshot(`restart-${BTAG}`)
  out.restart = { typed: await navP, snapshots: snap, exit: await Promise.race([b.exited, sleep(100).then(() => null)]) }
  for (const p of procs(b.profile)) try { process.kill(p.pid, 'SIGKILL') } catch {}
  return out
}

// P14: seeding launch with --no-startup-window, Storage.setCookies, Browser.close, restart, singleton.
CONFIGS.seed = async () => {
  const out = {}
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'p1828-seed-'))
  const t = now()
  const s1 = await launch({ profile, args: ['--no-startup-window'], startUrl: null })
  out.seedLaunch = { readyMs: s1.readyAt - t, version: s1.version.product, targets: (await s1.cdp.send('Target.getTargets')).targetInfos.map((x) => x.type + ' ' + x.url) }
  out.screenshot = xshot(`seed-no-window-${BTAG}`)
  await sleep(3000)
  out.seedAliveAfter3s = alive(s1.child.pid)
  const url = A + '/'
  const exp = Math.floor(Date.now() / 1000) + 86400
  out.setCookies = await s1.cdp.send('Storage.setCookies', { cookies: [
    { name: 'fixture_persist', value: 'invented-1', url, expires: exp },
    { name: 'fixture_session', value: 'invented-2', url },
    { name: 'fixture_lax', value: 'invented-3', url, expires: exp, sameSite: 'Lax' }
  ] }).then(() => 'ok', (e) => short(e))
  const tc = now()
  out.closeResult = await closeBrowser(s1)
  out.closeMs = now() - tc
  out.cookiesOnDisk = await cookieRows(profile)
  // Restart on the same profile: which cookies does a fixture see?
  const s2 = await launch({ profile })
  const E = await engine(s2.cdp)
  const tab = await E.tab()
  await E.navigate(tab, A + '/cookies')
  out.afterRestartCookieNames = serverLog.filter((l) => l.url === '/cookies').map((l) => l.cookieNames)
  // A second seeding launch while the first browser still holds the profile.
  const mark = E.events.length
  const t3 = now()
  const third = spawn(EXE, ['--user-data-dir=' + profile, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-sync', '--no-startup-window', '--enable-logging=stderr', ...(has('guard') ? ['--proxy-server=socks5://127.0.0.1:' + SOCKS_PORT] : [])], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })
  let err3 = ''
  third.stderr.on('data', (d) => { err3 += d })
  const thirdExit = new Promise((r) => third.on('exit', (code, signal) => r({ code, signal, ms: now() - t3 })))
  const c3 = pipeClient(third.stdio[3], third.stdio[4])
  const ans = await c3.send('Browser.getVersion', {}, undefined, 8000).then((r) => r.product, (e) => short(e))
  const ex3 = await Promise.race([thirdExit, sleep(30000).then(() => 'still running after 38 s')])
  await sleep(1500)
  const thirdProc = (() => { try { return { cmd: fs.readFileSync(`/proc/${third.pid}/cmdline`, 'utf8').replace(/\0/g, ' ').replace(profile, '<profile>').slice(0, 160), state: fs.readFileSync(`/proc/${third.pid}/stat`, 'utf8').split(') ')[1][0], wchan: fs.readFileSync(`/proc/${third.pid}/wchan`, 'utf8'), children: fs.readFileSync(`/proc/${third.pid}/task/${third.pid}/children`, 'utf8').trim() } } catch (e) { return short(e) } })()
  out.singleton = { secondLaunchAnswered: ans, secondLaunchExit: ex3, thirdProc, secondProcesses: procs(profile).filter((p) => p.pid !== s2.child.pid && p.type === 'browser').length, stderrTail: err3.trim().split('\n').slice(-6).map((l) => l.slice(0, 200)), firstBrowserEvents: E.events.slice(mark).filter((e) => e.m.startsWith('Target.')).map((e) => e.m + ' ' + (e.type || '') + ' ' + (e.url || '')) }
  if (typeof ex3 === 'string') third.kill('SIGKILL')
  out.exit = await closeBrowser(s2)
  return out
}

// P15: a password-saving preference written before the first launch.
CONFIGS.prefs = async () => {
  const pre = VARIANT !== 'control'
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'p1828-prefs-'))
  if (pre) { fs.mkdirSync(path.join(profile, 'Default')); fs.writeFileSync(path.join(profile, 'Default/Preferences'), JSON.stringify({ credentials_enable_service: false })) }
  const b = await launch({ profile })
  const E = await engine(b.cdp)
  const s = await E.tab()
  const out = { version: b.version, preWritten: pre }
  const p = await E.newTab()
  await E.navigate(p, 'chrome://prefs-internals').catch(() => {})
  await sleep(1000)
  const txt = await E.evalMain(p, 'document.body ? document.body.innerText : ""').catch((e) => 'error ' + short(e))
  const at = txt.indexOf('"credentials_enable_service"')
  const block = at >= 0 ? txt.slice(at, at + 300).replace(/\s+/g, ' ') : ''
  out.liveValue = at >= 0 ? { value: (/"value": (true|false)/.exec(block) || [null, 'not shown'])[1], metadata: (/"metadata": \[([^\]]*)\]/.exec(block) || [null, ''])[1].trim() } : 'absent from prefs-internals'
  await b.cdp.send('Target.closeTarget', { targetId: p.targetId })
  await b.cdp.send('Target.activateTarget', { targetId: s.targetId })
  await E.navigate(s, A + '/login.html')
  await E.evalMain(s, "document.getElementById('u').focus()")
  await b.cdp.send('Input.insertText', { text: 'fixture-user' }, s.sessionId)
  await E.evalMain(s, "document.getElementById('p').focus()")
  await b.cdp.send('Input.insertText', { text: 'invented-password' }, s.sessionId)
  for (const type of ['keyDown', 'keyUp']) await b.cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : undefined }, s.sessionId)
  await sleep(3000)
  out.afterSubmitUrl = (await b.cdp.send('Target.getTargetInfo', { targetId: s.targetId })).targetInfo.url.replace(A, 'A')
  out.screenshot = xshot(`prefs-${pre ? 'prewritten' : 'control'}-${BTAG}`)
  out.exit = await closeBrowser(b)
  const prefs = JSON.parse(fs.readFileSync(path.join(profile, 'Default/Preferences'), 'utf8'))
  out.fileValue = prefs.credentials_enable_service
  out.resetMarkers = Object.keys(prefs.prefs || {}).concat(Object.keys(prefs.profile || {})).filter((k) => /reset/i.test(k))
  return out
}

// P16 (browser side): which key store protects the cookie a fixture sets.
CONFIGS.keystore = async () => {
  const b = await launch({ args: ['--enable-logging=stderr', '--v=1'] })
  const E = await engine(b.cdp)
  const s = await E.tab()
  await E.navigate(s, A + '/setcookie')
  await sleep(1000)
  const out = { version: b.version, env: { XDG_CURRENT_DESKTOP: process.env.XDG_CURRENT_DESKTOP || null, DESKTOP_SESSION: process.env.DESKTOP_SESSION || null, bus: process.env.DBUS_SESSION_BUS_ADDRESS ? 'set' : 'unset' } }
  out.exit = await closeBrowser(b, 20000)
  out.cookies = await cookieRows(b.profile)
  out.log = b.stderr().split('\n').filter((l) => /os_crypt|OSCrypt|key_storage|password.?stor|libsecret|kwallet|keyring|Safe Storage|basic/i.test(l)).map((l) => l.replace(/^\[[^\]]*\]/, '').slice(0, 220)).slice(0, 25)
  out.localStateOsCrypt = (() => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(b.profile, 'Local State'), 'utf8')).os_crypt || {}) } catch { return null } })()
  return out
}

// P6: WebRTC candidates per switch, from a loaded page and from an isolated world on about:blank.
CONFIGS.webrtc = async () => {
  const args = { none: [], policy: ['--webrtc-ip-handling-policy=disable_non_proxied_udp'], force: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] }[VARIANT || 'none']
  const b = await launch({ args })
  const E = await engine(b.cdp)
  const s = await E.tab()
  const out = { version: b.version, variant: VARIANT || 'none', args }
  out.isolatedOnBlank = iceShape(await E.evalIso(s, ICE))
  await E.navigate(s, A + '/webrtc.html')
  out.mainOnPage = iceShape(await E.evalMain(s, ICE))
  out.isolatedOnPage = iceShape(await E.evalIso(s, ICE))
  out.exit = await closeBrowser(b)
  out.proxyLog = proxyLog.filter((l) => !l.allowed).map((l) => l.host + ':' + l.port)
  return out
}

// P13: a net log of the browser's own traffic and of a page that names outside hosts.
CONFIGS.egress = async () => {
  const v = VARIANT || 'socks'
  const netlog = path.join(OUT, `netlog-${v}-${BTAG}.json`)
  const args = ['--log-net-log=' + netlog]
  if (v === 'socks') args.push('--proxy-server=socks5://127.0.0.1:' + SOCKS_PORT, '--proxy-bypass-list=<-loopback>', '--webrtc-ip-handling-policy=disable_non_proxied_udp')
  if (v === 'http') args.push('--proxy-server=http://127.0.0.1:' + HTTP_PROXY_PORT, '--proxy-bypass-list=<-loopback>', '--webrtc-ip-handling-policy=disable_non_proxied_udp')
  const b = await launch({ args, guard: false })
  const E = await engine(b.cdp)
  const s = await E.tab()
  const idleMs = Number(opt('idle', '120000'))
  await sleep(idleMs)
  await E.navigate(s, A + '/egress.html')
  await sleep(5000)
  const out = { version: b.version, variant: v, idleMs, netns: fs.readlinkSync('/proc/self/ns/net'), interfaces: Object.keys(os.networkInterfaces()), onLine: await E.evalMain(s, 'navigator.onLine') }
  const urlOf = new Map(E.events.filter((e) => e.m === 'Network.requestWillBeSent').map((e) => [e.s + ':' + e.id, e.url]))
  out.remoteEndpoints = [...new Set(E.events.filter((e) => e.m === 'Network.responseReceived' && e.resp).map((e) => `${e.resp.ip}:${e.resp.port} for ${new URL(urlOf.get(e.s + ':' + e.id) || 'http://unknown/').host}`))]
  out.screenshot = xshot(`egress-${v}-${BTAG}`)
  out.rendererSeccomp = procs(b.profile).filter((p) => p.type === 'renderer').map((p) => { try { return /Seccomp:\s*(\d)/.exec(fs.readFileSync(`/proc/${p.pid}/status`, 'utf8'))[1] } catch { return '?' } })
  out.exit = await closeBrowser(b, 20000)
  out.proxyLog = proxyLog.map((l) => `${l.kind} ${l.host}:${l.port} ${l.allowed ? 'forwarded' : 'refused'}`)
  out.netlog = summarizeNetLog(netlog)
  return out
}
function summarizeNetLog(file) {
  let text = fs.readFileSync(file, 'utf8').trim()
  let log
  try { log = JSON.parse(text) } catch { text = text.replace(/,\s*$/, ''); log = JSON.parse(text + ']}') }
  const names = Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([k, v]) => [v, k]))
  const pick = {}
  const add = (k, v) => { (pick[k] = pick[k] || new Set()).add(v) }
  const udpBySource = new Map()
  for (const e of log.events) {
    const n = names[e.type]
    const p = e.params || {}
    if (n === 'UDP_CONNECT' && p.address) udpBySource.set(e.source.id, p.address)
    if (n === 'UDP_BYTES_SENT' && udpBySource.has(e.source.id)) add('udpBytesSentTo', udpBySource.get(e.source.id))
    if (/CONNECT/.test(n) && p.address) add('connect:' + n, p.address)
    if (/HOST_RESOLVER/.test(n) && p.host) add('resolve:' + n, p.host)
    if (n === 'URL_REQUEST_START_JOB' && p.url) add('urlRequests', p.url.replace(/^(\w+:\/\/[^/]+).*/, '$1'))
    if (/QUIC_SESSION$/.test(n) && p.host) add('quicSessions', p.host)
    if (n === 'SOCKS5_CONNECT' || n === 'SOCKS_CONNECT') add('socksConnects', JSON.stringify(p))
  }
  return { events: log.events.length, ...Object.fromEntries(Object.entries(pick).map(([k, v]) => [k, [...v].sort()])) }
}

// P13 helper: a DNS listener on 127.0.0.1:53 inside the namespace, which answers every query
// with NXDOMAIN and logs the name. Run as the namespace's root, beside the egress run.
CONFIGS.dnslog = async () => {
  const dgram = await import('node:dgram')
  const queries = []
  const sock = dgram.createSocket('udp4')
  sock.on('message', (msg, rinfo) => {
    let off = 12
    const labels = []
    while (msg[off]) { labels.push(msg.subarray(off + 1, off + 1 + msg[off]).toString()); off += msg[off] + 1 }
    queries.push({ t: now(), name: labels.join('.'), qtype: msg.readUInt16BE(off + 1) })
    const r = Buffer.from(msg.subarray(0, off + 5))
    r[2] = 0x80 | (msg[2] & 0x01); r[3] = 0x83; r.writeUInt16BE(0, 6); r.writeUInt16BE(0, 8); r.writeUInt16BE(0, 10)
    sock.send(r, rinfo.port, rinfo.address)
  })
  await new Promise((r) => sock.bind(53, '127.0.0.1', r))
  await sleep(Number(opt('duration', '200000')))
  sock.close()
  return { queries }
}

// P20: install locations on this host. Launches nothing.
CONFIGS.discover = async () => {
  // Linux paths from playwright-core 1.63.0 lib/coreBundle.js:33222-33256, then PATH names.
  const table = ['/opt/google/chrome/chrome', '/opt/google/chrome-beta/chrome', '/opt/google/chrome-unstable/chrome', '/opt/google/chrome-canary/chrome', '/opt/microsoft/msedge/msedge', '/opt/microsoft/msedge-beta/msedge', '/opt/microsoft/msedge-dev/msedge']
  const names = ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser', 'brave', 'brave-origin', 'chromium', 'chromium-browser']
  const dirs = (process.env.PATH || '').split(':')
  const onPath = Object.fromEntries(names.map((n) => [n, (dirs.map((d) => path.join(d, n)).find((f) => fs.existsSync(f)) || null)]))
  const snap = spawnSync('snap', ['list'], { encoding: 'utf8' })
  const flatpak = spawnSync('flatpak', ['list', '--app'], { encoding: 'utf8' })
  return {
    table: Object.fromEntries(table.map((f) => [f, fs.existsSync(f)])),
    onPath: Object.fromEntries(Object.entries(onPath).map(([k, v]) => [k, v && { path: v, real: fs.realpathSync(v) }])),
    snapBrowsers: snap.status === 0 ? snap.stdout.split('\n').filter((l) => /chrom|brave|edge/i.test(l)) : 'snap failed: ' + (snap.error ? snap.error.code : snap.status),
    flatpak: flatpak.error ? 'flatpak not installed: ' + flatpak.error.code : flatpak.stdout.split('\n').filter((l) => /chrom|brave|edge/i.test(l)),
    playwrightCache: fs.readdirSync(path.join(os.homedir(), '.cache/ms-playwright')).filter((d) => d.startsWith('chromium'))
  }
}

// P18: the Operator opens DevTools on a recorded tab.
CONFIGS.devtools = async () => {
  const b = await launch()
  const E = await engine(b.cdp)
  const s = await E.tab()
  await E.navigate(s, A + '/facts.html?devtools=1')
  const mark = E.events.length
  const out = { version: b.version }
  if (VARIANT === 'keyboard') { await sleep(4000); out.open = 'F12 through XTest: ' + xkeys('Escape', 'click:300,500', 'F12') }
  else out.open = await b.cdp.send('Target.openDevTools', { targetId: s.targetId }).then((r) => r && 'Target.openDevTools answered', (e) => short(e))
  await sleep(4000)
  out.screenshot = xshot(`devtools-${BTAG}-${VARIANT || 'cdp'}`)
  out.eventsOnOpen = E.events.slice(mark).filter((e) => e.m.startsWith('Target.') || e.m.startsWith('Inspector.')).map((e) => ({ m: e.m, type: e.type, url: e.url && e.url.slice(0, 60), s: e.s }))
  const m2 = E.events.length
  await E.navigate(s, A + '/facts.html?after-devtools=1')
  out.afterNavigate = { sessionDetached: Boolean(s.detachedAt), documentOnSession: E.events.slice(m2).some((e) => e.s === s.n && e.m === 'Network.requestWillBeSent' && (e.url || '').includes('after-devtools')), eventsOnSession: E.events.slice(m2).filter((e) => e.s === s.n).length }
  out.evaluateStillWorks = await E.evalMain(s, 'location.search').catch((e) => short(e))
  out.sessions = E.sessionList()
  out.exit = await closeBrowser(b)
  return out
}

// ---------- Electron main-process configurations ----------
CONFIGS.safestorage = async ({ electron }) => {
  const { app, safeStorage } = electron
  await app.whenReady()
  const out = { electron: process.versions.electron, env: { XDG_CURRENT_DESKTOP: process.env.XDG_CURRENT_DESKTOP || null, bus: process.env.DBUS_SESSION_BUS_ADDRESS ? 'set' : 'unset' } }
  out.isEncryptionAvailable = safeStorage.isEncryptionAvailable()
  out.backend = safeStorage.getSelectedStorageBackend()
  try { out.prefix = safeStorage.encryptString('invented fixture').subarray(0, 3).toString('latin1') } catch (e) { out.prefix = 'error ' + short(e) }
  return out
}
CONFIGS.shortcut = async ({ electron }) => {
  const { app, globalShortcut } = electron
  await app.whenReady()
  const fired = []
  const accel = 'CommandOrControl+Shift+F9'
  const out = { electron: process.versions.electron, display: process.env.DISPLAY, session: process.env.XDG_SESSION_TYPE || null, desktop: process.env.XDG_CURRENT_DESKTOP || null }
  out.registered = globalShortcut.register(accel, () => fired.push(now()))
  out.isRegistered = globalShortcut.isRegistered(accel)
  const b = await launch()
  const E = await engine(b.cdp)
  const s = await E.tab()
  await E.navigate(s, A + '/keys.html')
  await sleep(1500)
  out.xtest = xkeys('click:640,400', 'a', 'Control_L+Shift_L+F9', 'b')
  await sleep(1000)
  out.firedCount = fired.length
  out.pageKeys = await E.evalMain(s, 'window.__keys')
  out.chrome = b.version.product
  out.exit = await closeBrowser(b)
  globalShortcut.unregisterAll()
  return out
}
CONFIGS['electron-ws'] = async ({ electron }) => {
  if (electron) await electron.app.whenReady()
  const out = { electron: process.versions.electron, electronMain: ELECTRON_MAIN, typeofWebSocket: typeof WebSocket }
  const b = await launch({ pipe: false, port: 9335 })
  out.portModeProduct = b.version.product
  out.exit = await closeBrowser(b)
  return out
}
CONFIGS['electron-mhtml'] = async ({ electron }) => {
  const { app, BrowserWindow } = electron
  await app.whenReady()
  // Configured like renderPageInHiddenWindow (backgroundRenderer.ts:385-397), without the consent filter.
  const win = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'recapture-probe-' + Date.now(), backgroundThrottling: false, offscreen: true } })
  const wc = win.webContents
  await wc.loadURL(A + '/mhtml.html')
  await sleep(1500)
  const f1 = path.join(OUT, 'mhtml-electron-savePage.mhtml')
  await wc.savePage(f1, 'MHTML')
  const out = { electron: process.versions.electron, chrome: process.versions.chrome, savePageBytes: fs.statSync(f1).size }
  wc.debugger.attach('1.3')
  try { const r = await wc.debugger.sendCommand('Page.captureSnapshot', { format: 'mhtml' }); fs.writeFileSync(path.join(OUT, 'mhtml-electron-cdp.mhtml'), r.data); out.cdpSnapshot = { ok: true, chars: r.data.length } } catch (e) { out.cdpSnapshot = { ok: false, error: short(e) } }
  win.destroy()
  return out
}
// P24: compare MHTML parts by Content-Location, type, encoding, and decoded digest.
CONFIGS['mhtml-compare'] = async () => {
  const parse = (f) => {
    const text = fs.readFileSync(f, 'latin1')
    const boundary = /boundary="?([^";\r\n]+)"?/i.exec(text)[1]
    const head = text.split(/\r?\n\r?\n/)[0]
    const parts = text.split('--' + boundary).slice(1, -1).map((p) => {
      const [h, ...rest] = p.replace(/^\r?\n/, '').split(/\r?\n\r?\n/)
      const hdr = Object.fromEntries(h.split(/\r?\n(?=\S)/).map((l) => [l.split(':')[0].toLowerCase(), l.slice(l.indexOf(':') + 1).replace(/\r?\n\s+/g, ' ').trim()]))
      let body = rest.join('\r\n\r\n')
      const enc = (hdr['content-transfer-encoding'] || '').toLowerCase()
      let buf = enc === 'base64' ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : enc === 'quoted-printable' ? Buffer.from(body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16))).replace(/\r?\n$/, ''), 'latin1') : Buffer.from(body, 'latin1')
      // Frame parts are named by a per-load frame token; compare with the token masked.
      const masked = Buffer.from(buf.toString('latin1').replace(/cid:frame-[0-9A-F]+@mhtml\.blink/g, 'cid:frame-X'), 'latin1')
      return { location: (hdr['content-location'] || '').replace(A, 'A').replace(B, 'B'), type: (hdr['content-type'] || '').split(';')[0], encoding: enc, id: hdr['content-id'] ? 'yes' : 'no', digest: sha(masked), rawDigest: sha(buf), bytes: buf.length }
    })
    return { headerNames: head.split(/\r?\n/).map((l) => l.split(':')[0]).filter((x) => /^[A-Za-z-]+$/.test(x)), parts }
  }
  const files = ['mhtml-electron-savePage.mhtml', 'mhtml-electron-cdp.mhtml', 'mhtml-chrome.mhtml', 'mhtml-cft.mhtml', 'mhtml-cft-nofieldtrial.mhtml', 'mhtml-chromium.mhtml'].filter((f) => fs.existsSync(path.join(OUT, f)))
  const parsed = Object.fromEntries(files.map((f) => [f, parse(path.join(OUT, f))]))
  const ref = parsed[files[0]]
  const cmp = {}
  for (const f of files.slice(1)) {
    const o = parsed[f]
    cmp[f + ' vs ' + files[0]] = {
      sameHeaderNames: JSON.stringify(o.headerNames) === JSON.stringify(ref.headerNames),
      sameLocations: JSON.stringify(o.parts.map((p) => p.location)) === JSON.stringify(ref.parts.map((p) => p.location)),
      differingParts: ref.parts.map((p) => { const q = o.parts.find((x) => x.location === p.location); return !q ? { location: p.location, missing: true } : q.digest !== p.digest || q.type !== p.type || q.encoding !== p.encoding ? { location: p.location, type: [p.type, q.type], encoding: [p.encoding, q.encoding], bytes: [p.bytes, q.bytes] } : null }).filter(Boolean),
      extraParts: o.parts.filter((q) => !ref.parts.some((p) => p.location === q.location)).map((q) => q.location)
    }
  }
  return { files, parsed, cmp }
}

// ---------- entry ----------
async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  let electron = null
  if (ELECTRON_MAIN) {
    electron = await import('electron')
    if (CONFIG === 'electron-mhtml') { electron.app.commandLine.appendSwitch('no-sandbox'); electron.app.commandLine.appendSwitch('disable-dev-shm-usage') }
    electron.app.on('window-all-closed', () => {})
  }
  const exit = (code) => { for (const l of launched) { try { l.child.kill('SIGKILL') } catch {} for (const p of procs(l.profile)) { try { process.kill(p.pid, 'SIGKILL') } catch {} } } electron ? electron.app.exit(code) : process.exit(code) }
  setTimeout(() => { console.error('probe timeout'); exit(2) }, Number(opt('timeout', '300000')))
  await startServers()
  await startSocks()
  await startHttpProxy()
  if (!CONFIGS[CONFIG]) { console.error('unknown config', CONFIG, Object.keys(CONFIGS).join(' ')); exit(1); return }
  const result = await CONFIGS[CONFIG]({ electron })
  const browserless = ['safestorage', 'electron-mhtml', 'mhtml-compare', 'discover'].includes(CONFIG)
  const name = [CONFIG, ELECTRON_MAIN && ['bodies', 'electron-ws'].includes(CONFIG) ? 'main' : null, browserless ? null : BROWSER, VARIANT || null, opt('mode', null), opt('durable', null), opt('sites', null), opt('resume', null), opt('tag', null)].filter(Boolean).join('-')
  fs.writeFileSync(path.join(OUT, `result-${name}.json`), JSON.stringify({ config: CONFIG, argv: ARGS, ...result, guardProxyLog: CONFIG === 'egress' ? undefined : proxyLog.map((l) => `${l.host}:${l.port} ${l.allowed ? 'forwarded' : 'refused'}`) }, null, 2))
  console.log('wrote', `result-${name}.json`)
  exit(0)
}
main().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(1) })
```

`bus.conf`, a session bus with no service activation, for P16's GNOME sessions:

```xml
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
```

`resolv.conf`, which points P13's namespace at the DNS listener:

```text
nameserver 127.0.0.1
```

The batch, as it ran on the first host. `batch.out` holds one `exit <code> <command>` line per run,
for the pull request body. The P12 `bodies` commands ran a second time, unchanged, after the script
began recording mismatch details (`fetched.mismatches`); P12 reports that second run. The script's
last edit landed during P13's Direct run on Chrome: the five P13 runs after that one ran on the
version #1842 printed, and the earlier configurations on a copy without those lines, which only
`bodies` uses.

```shell
#!/usr/bin/env bash
# Every configuration the spike reports. Run from the repository root. S holds probe.mjs,
# bus.conf, and resolv.conf; results land in $S/out. Each line of $S/batch.out is
# "exit <code> <command>".
S=/tmp/p1828
E=node_modules/.bin/electron
P=$S/probe.mjs
U=$(id -u); G=$(id -g)
mkdir -p $S/out
: > $S/batch.out
run() { bash -c "$1" > "$S/logs/$(echo "$1" | md5sum | cut -c1-10).log" 2>&1; echo "exit $? $1" | tee -a $S/batch.out; }
mkdir -p $S/logs
N="ELECTRON_RUN_AS_NODE=1 xvfb-run --auto-servernum $E $P"
M="xvfb-run --auto-servernum $E --no-sandbox $P"
X="--probe-guard --probe-resume=pipeline"

# Launched-browser configurations, outside any namespace, browser traffic sent to the refusing proxy.
for b in chrome cft; do
  run "$N pipe $X --probe-browser=$b"
  run "$N page-reads $X --probe-browser=$b"
  run "PROBE_PORT_A=18281 PROBE_PORT_B=18282 $N artifacts $X --probe-browser=$b"
  for d in none enable configure; do run "$N popups $X --probe-browser=$b --probe-variant=$d"; done
  for r in await pipeline; do run "$N newtabs --probe-guard --probe-browser=$b --probe-variant=$r --probe-timeout=280000"; done
  run "$N frames $X --probe-browser=$b"
  run "$N sw $X --probe-browser=$b"
  run "$N bfcache $X --probe-browser=$b"
  run "$N speculation $X --probe-browser=$b"
  run "$N speculation $X --probe-browser=$b --probe-variant=diag"
  run "$N order $X --probe-browser=$b"
  run "$N p8 $X --probe-browser=$b"
  run "$N seed $X --probe-browser=$b"
  for v in prewritten control; do run "$N prefs $X --probe-browser=$b --probe-variant=$v"; done
  for v in none policy force; do run "$N webrtc $X --probe-browser=$b --probe-variant=$v"; done
  for v in cdp keyboard; do run "$N devtools $X --probe-browser=$b --probe-variant=$v"; done
  run "$M bodies $X --probe-browser=$b --probe-mode=none --probe-timeout=580000"
  run "$M bodies $X --probe-browser=$b --probe-mode=eager --probe-timeout=580000"
  run "$M bodies $X --probe-browser=$b --probe-mode=capture --probe-sites=same --probe-timeout=580000"
  run "$M bodies $X --probe-browser=$b --probe-mode=capture --probe-sites=cross --probe-timeout=580000"
  for d in enable configure; do run "$M bodies $X --probe-browser=$b --probe-mode=capture --probe-sites=cross --probe-durable=$d --probe-timeout=580000"; done
  run "$N electron-ws $X --probe-browser=$b"
  run "$M electron-ws $X --probe-browser=$b"
done
run "PROBE_PORT_A=18281 PROBE_PORT_B=18282 $N artifacts $X --probe-browser=cft --probe-tag=nofieldtrial --probe-extra=--disable-field-trial-config"
run "PROBE_PORT_A=18281 PROBE_PORT_B=18282 $M electron-mhtml"
run "ELECTRON_RUN_AS_NODE=1 $E $P mhtml-compare"
run "ELECTRON_RUN_AS_NODE=1 $E $P discover"
run "$M shortcut $X --probe-browser=chrome"

# P16: the host as it is, then two GNOME sessions on a private bus with no service activation.
ISO="export XDG_DATA_HOME=$S/kr/data XDG_RUNTIME_DIR=$S/kr/run XDG_CURRENT_DESKTOP=GNOME;"
KR="printf fixture-keyring-pass | gnome-keyring-daemon --unlock --components=secrets >/dev/null;"
FRESH="rm -rf $S/kr && mkdir -p $S/kr/data $S/kr/run && chmod 700 $S/kr/run"
BUS="dbus-run-session --config-file=$S/bus.conf --"
for b in chrome cft; do
  run "$N keystore $X --probe-browser=$b --probe-tag=host"
  run "$FRESH && $BUS sh -c '$ISO $KR $N keystore $X --probe-browser=$b --probe-tag=gnome-keyring'"
  run "$FRESH && $BUS sh -c '$ISO $N keystore $X --probe-browser=$b --probe-tag=gnome-no-secret-service'"
done
run "$M safestorage --probe-tag=host"
run "$FRESH && $BUS sh -c '$ISO $KR $M safestorage --probe-tag=gnome-keyring'"
run "$FRESH && $BUS sh -c '$ISO $M safestorage --probe-tag=gnome-no-secret-service'"

# P13: the spec's Egress wrapper as written, then the same run under a nested user namespace
# that maps the caller's own uid, with a DNS listener on loopback.
run "unshare -rn sh -c 'ip link set lo up && $N egress --probe-variant=socks --probe-tag=spec-wrapper'"
for b in chrome cft; do
  for v in direct socks http; do
    run "unshare -rnm sh -c 'ip link set lo up && mount --bind $S/resolv.conf /etc/resolv.conf && { ELECTRON_RUN_AS_NODE=1 $E $P dnslog --probe-browser=$b --probe-tag=$v --probe-duration=170000 & } && sleep 1 && unshare -U --map-user=$U --map-group=$G env $N egress --probe-browser=$b --probe-variant=$v && wait'"
  done
done
echo done >> $S/batch.out
```

The rerun, as it ran on the second host on 2026-11-03. Its own `batch.out` holds one
`exit <code> <command>` line for each of its 48 runs, and the `done` line the third part wrote
before the fourth part ran. Every run exited 0 except the spec's Egress wrapper under P13, which
exited 1, as on the first host. `$S/xdg-empty` holds no `chromium-flags.conf`, and
`$S/xdg-control/chromium-flags.conf` holds the control's one invented switch. The first two parts
of the batch ran with the same variables and `run` function: the three runs above the P3 comment,
then, after the script gained P3's candidates, the P3 loop.

```shell
#!/usr/bin/env bash
# Second-host reruns. Run from the repository root. S holds probe.mjs and bus.conf; results land
# in $S/out. Each line of $S/batch.out is "exit <code> <command>".
S=${S:?set S to the scratch directory}
E=node_modules/.bin/electron
P=$S/probe.mjs
export PROBE_OUT=$S/out
mkdir -p "$S/out" "$S/logs" "$S/xdg-empty" "$S/xdg-control"
printf -- '--probe-launcher-marker\n' > "$S/xdg-control/chromium-flags.conf"
run() {
  bash -c "$1" > "$S/logs/$(echo "$1" | md5sum | cut -c1-10).log" 2>&1
  echo "exit $? $1" | tee -a "$S/batch.out"
  rm -rf /tmp/p1828-profile-*
  df -h /tmp | tail -1
}
# The live Hyprland session is never used: no Wayland variables, Xvfb at the first host's screen
# size, a private session bus with no service activation, and an empty launcher flags directory.
H="env -u WAYLAND_DISPLAY -u XDG_SESSION_TYPE -u ELECTRON_OZONE_PLATFORM_HINT"
BUS="dbus-run-session --config-file=$S/bus.conf --"
XV="xvfb-run --auto-servernum -s '-screen 0 1280x1024x24'"
N="$BUS $H XDG_CONFIG_HOME=$S/xdg-empty ELECTRON_RUN_AS_NODE=1 $XV $E $P"
X="--probe-guard --probe-resume=pipeline"

run "$N pipe $X --probe-browser=chromium"
run "$BUS $H XDG_CONFIG_HOME=$S/xdg-control ELECTRON_RUN_AS_NODE=1 $XV $E $P pipe $X --probe-browser=chromium --probe-tag=launcher-control"
run "$H XDG_CONFIG_HOME=$S/xdg-empty ELECTRON_RUN_AS_NODE=1 $E $P discover"

# P3, five times, on the script with the detector candidates.
for i in 1 2 3 4 5; do run "$N page-reads $X --probe-browser=chromium --probe-tag=run$i"; done
```

P3's figures come from the five result files, read with this command after the batch:

```shell
node -e '
const runs = [1, 2, 3, 4, 5].map((i) => require(process.argv[1] + "/result-page-reads-chromium-pipeline-run" + i + ".json"))
for (const k of Object.keys(runs[0].detectors)) console.log(k, JSON.stringify(runs.map((r) => [r.detectors[k].controlSeparates, r.detectors[k].negative, r.detectors[k].positive])))
for (const v of Object.keys(runs[0].variants)) {
  const xs = runs.flatMap((r) => r.variants[v].detector)
  const per = (f) => runs.map((r) => f(r.variants[v])).join(" ")
  console.log(v, ["before", "during", "after"].map((p) => p + " " + xs.filter((x) => x.phase === p && x.prepareStackTrace).length + "/" + xs.filter((x) => x.phase === p).length).join(", "),
    "| stackRead", per((x) => x.after.log.stackRead), "| scroll", per((x) => x.after.log.scroll), "| lazy", per((x) => x.lazyRequests), "| vvResize", per((x) => x.before.log.vvResize + ">" + x.after.log.vvResize),
    "| focus", per((x) => x.before.log.focus.length + ">" + x.after.log.focus.length), "| unlock", per((x) => JSON.stringify(x.scroll ? x.scroll.prior : "-")))
}' "$S/out"
```

The launcher readings under [Second host](#second-host) came from two commands that start no
browser, with the user's own configuration and with the scratch directory:

```shell
/usr/bin/chromium --help
XDG_CONFIG_HOME=$S/xdg-empty /usr/bin/chromium --help
```

The third part of the batch ran after the script gained `mhtml-chromium.mhtml`, with variables of
its own. `XV` quotes the screen size with double quotes so that it survives the `sh -c` of the P16
and P13 commands. `run` also kills any browser still running on a probe profile, which never
happened, and removes every `/tmp/p1828-*` directory. `$S/pybin/python3` is a two-line shell script
that runs the existing Python environment named under [Second host](#second-host). The file below
is the batch as it ran, with the scratch path replaced by `${S:?...}`.

```shell
#!/usr/bin/env bash
# Second-host reruns, slice 3: Chromium 154's remaining configurations, P16 on private buses, P24,
# and P13. Run from the repository root. Each line of $S/batch.out is "exit <code> <command>".
S=${S:?set S to the scratch directory}
E=node_modules/.bin/electron
P=$S/probe.mjs
U=$(id -u); G=$(id -g)
export PROBE_OUT=$S/out
# python3 runs an existing Python 3.11 environment that already holds Pillow and pypdf.
export PATH=$S/pybin:$PATH
mkdir -p "$S/out" "$S/logs" "$S/xdg-empty"
run() {
  bash -c "$1" > "$S/logs/$(echo "$1" | md5sum | cut -c1-10).log" 2>&1
  echo "exit $? $1" | tee -a "$S/batch.out"
  pkill -KILL -f -- '^/usr/lib/chromium/chromium .*--user-data-dir=/tmp/p1828-' && echo "killed a leftover probe browser"
  rm -rf /tmp/p1828-*
  df -h /tmp | tail -1
}
# As before: no Wayland variables, Xvfb at the first host's screen size, a private session bus with
# no service activation, and a launcher flags directory with no chromium-flags.conf.
H="env -u WAYLAND_DISPLAY -u XDG_SESSION_TYPE -u ELECTRON_OZONE_PLATFORM_HINT"
BUS="dbus-run-session --config-file=$S/bus.conf --"
XV='xvfb-run --auto-servernum -s "-screen 0 1280x1024x24"'
L="$H XDG_CONFIG_HOME=$S/xdg-empty"
N="$BUS $L ELECTRON_RUN_AS_NODE=1 $XV $E $P"
M="$BUS $L $XV $E --no-sandbox $P"
X="--probe-guard --probe-resume=pipeline"
b=chromium

run "PROBE_PORT_A=18281 PROBE_PORT_B=18282 $N artifacts $X --probe-browser=$b"
for d in none enable configure; do run "$N popups $X --probe-browser=$b --probe-variant=$d"; done
for r in await pipeline; do run "$N newtabs --probe-guard --probe-browser=$b --probe-variant=$r --probe-timeout=280000"; done
run "$N frames $X --probe-browser=$b"
run "$N sw $X --probe-browser=$b"
run "$N bfcache $X --probe-browser=$b"
run "$N speculation $X --probe-browser=$b"
run "$N speculation $X --probe-browser=$b --probe-variant=diag"
run "$N order $X --probe-browser=$b"
run "$N p8 $X --probe-browser=$b"
run "$N seed $X --probe-browser=$b"
for v in prewritten control; do run "$N prefs $X --probe-browser=$b --probe-variant=$v"; done
for v in none policy force; do run "$N webrtc $X --probe-browser=$b --probe-variant=$v"; done
for v in cdp keyboard; do run "$N devtools $X --probe-browser=$b --probe-variant=$v"; done
run "$M bodies $X --probe-browser=$b --probe-mode=none --probe-timeout=580000"
run "$M bodies $X --probe-browser=$b --probe-mode=eager --probe-timeout=580000"
run "$M bodies $X --probe-browser=$b --probe-mode=capture --probe-sites=same --probe-timeout=580000"
run "$M bodies $X --probe-browser=$b --probe-mode=capture --probe-sites=cross --probe-timeout=580000"
for d in enable configure; do run "$M bodies $X --probe-browser=$b --probe-mode=capture --probe-sites=cross --probe-durable=$d --probe-timeout=580000"; done
run "$N electron-ws $X --probe-browser=$b"
run "$M electron-ws $X --probe-browser=$b"
run "PROBE_PORT_A=18281 PROBE_PORT_B=18282 $M electron-mhtml"
run "$H ELECTRON_RUN_AS_NODE=1 $E $P mhtml-compare"

# P16: two GNOME sessions on a private bus with no service activation. The host-as-is runs are not
# made here: on this host they would reach the desktop session's bus and its login keyring.
ISO="export XDG_DATA_HOME=$S/kr/data XDG_RUNTIME_DIR=$S/kr/run XDG_CURRENT_DESKTOP=GNOME;"
KR="printf fixture-keyring-pass | gnome-keyring-daemon --unlock --components=secrets >/dev/null;"
FRESH="rm -rf $S/kr && mkdir -p $S/kr/data $S/kr/run && chmod 700 $S/kr/run"
N1="$L ELECTRON_RUN_AS_NODE=1 $XV $E $P"
M1="$L $XV $E --no-sandbox $P"
run "$FRESH && $BUS sh -c '$ISO $KR $N1 keystore $X --probe-browser=$b --probe-tag=gnome-keyring'"
run "$FRESH && $BUS sh -c '$ISO $N1 keystore $X --probe-browser=$b --probe-tag=gnome-no-secret-service'"
run "$FRESH && $BUS sh -c '$ISO $KR $M1 safestorage --probe-tag=gnome-keyring'"
run "$FRESH && $BUS sh -c '$ISO $M1 safestorage --probe-tag=gnome-no-secret-service'"

# P13: the spec's Egress wrapper as written, then the nested user namespace with the DNS listener,
# which first answers one lookup from Node's resolver ($S/dnscheck.cjs).
run "unshare -rn sh -c 'ip link set lo up && $N egress --probe-variant=socks --probe-tag=spec-wrapper --probe-browser=$b'"
for v in direct socks http; do
  run "unshare -rnm sh -c 'ip link set lo up && mount --bind $S/resolv.conf /etc/resolv.conf && { ELECTRON_RUN_AS_NODE=1 $E $P dnslog --probe-browser=$b --probe-tag=$v --probe-duration=170000 & } && sleep 1 && ELECTRON_RUN_AS_NODE=1 $E $S/dnscheck.cjs && unshare -U --map-user=$U --map-group=$G env $N egress --probe-browser=$b --probe-variant=$v && wait'"
done
echo done >> "$S/batch.out"
```

`dnscheck.cjs`, beside the script, which each P13 run calls inside the namespace before the
browser starts:

```js
// P13: one lookup through Node's own resolver, which reads /etc/resolv.conf, to show the listener answers.
const { Resolver } = require('node:dns').promises
new Resolver().resolve4('listener-check.egress-probe.test').then((a) => console.log('answered', a), (e) => console.log('failed', e.code))
```

A fourth part, after the third, was one more `pipe` run with the third part's variables, for P19's
screenshot:

```shell
run "$N pipe $X --probe-browser=chromium --probe-tag=banners"
```

P12's second-host figures come from `p12-figures.cjs`, run as `node "$S/p12-figures.cjs" "$S/out"
chromium`:

```js
// P12 figures from the six `bodies` result files. Usage: node p12-figures.cjs <out directory> <browser>
const [dir, browser] = process.argv.slice(2)
const modes = ['none', 'eager', 'capture-same', 'capture-cross', 'capture-enable-cross', 'capture-configure-cross']
const cpu = (r) => r.cpuMs.user + r.cpuMs.system
let base
for (const m of modes) {
  const r = require(`${dir}/result-bodies-main-${browser}-${m}-pipeline.json`)
  const { browsingMs, eventLoopDelayMs: d, pipe, fetched, perPage, retainedAtEnd } = r
  base = base || r
  const added = cpu(r) - cpu(base)
  console.log(m, JSON.stringify({
    browsingS: +(browsingMs / 1000).toFixed(1), cpuS: +(cpu(r) / 1000).toFixed(2),
    delayP99Ms: Math.round(d.p99), delayMaxMs: Math.round(d.max), pipeMB: +(pipe.bytes / 1e6).toFixed(1),
    returned: fetched.ok, notReturned: fetched.failed, errors: fetched.errors, wrongBodies: fetched.mismatches,
    bodyMB: +(fetched.bytes / 1e6).toFixed(1), addedCpuS: +(added / 1000).toFixed(2),
    addedMsPerMB: fetched.bytes ? +(added / (fetched.bytes / 1e6)).toFixed(1) : null,
    pagesShort: perPage.filter((p) => p.fetched < p.finished), retainedAtEnd
  }))
}
```

P13's second-host figures come from `p13-figures.cjs`, run as `node "$S/p13-figures.cjs" "$S/out"
chromium`, which reads the raw net logs:

```js
// P13 figures the script's summarizeNetLog does not keep: per net log, every connect attempt with
// its address and error, every resolver job with the task that answered it and its outcome,
// every address a UDP socket sent bytes to, and the IPv6 reachability checks not answered from
// cache. Usage: node p13-figures.cjs <out directory> <browser>
const fs = require('node:fs')
const path = require('node:path')
const [dir, browser] = process.argv.slice(2)
for (const v of ['direct', 'socks', 'http']) {
  let text = fs.readFileSync(path.join(dir, `netlog-${v}-${browser}.json`), 'utf8').trim()
  let log
  try { log = JSON.parse(text) } catch { log = JSON.parse(text.replace(/,\s*$/, '') + ']}') }
  const names = Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([k, n]) => [n, k]))
  const { PHASE_BEGIN: begin, PHASE_END: end } = log.constants.logEventPhase
  const open = new Map()
  const connects = {}
  const jobHost = new Map()
  const jobs = {}
  const taskCounts = { HOST_RESOLVER_MANAGER_JOB: 0 }
  const udpBySource = new Map()
  const udpSentTo = new Set()
  let uncachedIpv6Checks = 0
  const resolved = new Set()
  const tried = new Set()
  for (const e of log.events) {
    const n = names[e.type]
    const p = e.params || {}
    const id = e.source.id
    if (n === 'HOST_RESOLVER_MANAGER_JOB' && e.phase === begin) { jobHost.set(id, p.host); taskCounts[n]++ }
    if (n === 'HOST_RESOLVER_MANAGER_IPV6_REACHABILITY_CHECK' && !p.cached) uncachedIpv6Checks++
    if (/^HOST_RESOLVER_.*TASK$/.test(n) && e.phase === end && jobHost.has(id)) {
      const k = `${jobHost.get(id)} ${n}`
      taskCounts[n] = (taskCounts[n] || 0) + 1
      jobs[k] = p.net_error ? `net_error ${p.net_error}` : `${(p.address_list || []).length} addresses`
      for (const a of p.address_list || []) resolved.add(a.replace(/:0$/, ''))
    }
    if (n === 'UDP_CONNECT' && e.phase === begin) udpBySource.set(id, p.address)
    if (n === 'TCP_CONNECT_ATTEMPT' && e.phase === begin && !/^127\./.test(p.address)) tried.add(p.address)
    if (n === 'UDP_BYTES_SENT' && udpBySource.has(id)) udpSentTo.add(udpBySource.get(id))
    if ((n === 'UDP_CONNECT' || n === 'TCP_CONNECT_ATTEMPT') && e.phase === begin) open.set(n + id, `${n} ${p.address}`)
    if ((n === 'UDP_CONNECT' || n === 'TCP_CONNECT_ATTEMPT') && e.phase === end && open.has(n + id)) {
      const k = `${open.get(n + id)} ${p.net_error ? `net_error ${p.net_error}` : p.os_error ? `os_error ${p.os_error}` : 'no error'}`
      connects[k] = (connects[k] || 0) + 1
      open.delete(n + id)
    }
  }
  for (const k of open.values()) connects[`${k} no end`] = (connects[`${k} no end`] || 0) + 1
  const triedIps = new Set([...tried].map((a) => a.replace(/:\d+$/, '')))
  const outsideLoopback = { pairs: tried.size, ips: triedIps.size, allResolved: [...triedIps].every((a) => resolved.has(a)) }
  console.log(JSON.stringify({ variant: v, connects, outsideLoopback, udpSentTo: [...udpSentTo], uncachedIpv6Checks, taskCounts, jobs }, null, 1))
}
```

The resolver check under P13 ran these two commands after the batch, the second to count distinct
addresses:

```shell
unshare -rnm sh -c "ip link set lo up && mount --bind $S/resolv.conf /etc/resolv.conf && ip -brief address && cat /etc/resolv.conf && getent -s hosts:files ahosts www.google.com; echo \"files exit \$?\"; getent -s hosts:resolve ahosts www.google.com | wc -l; getent -s hosts:resolve ahosts www.google.com >/dev/null; echo \"resolve exit \$?\""
unshare -rnm sh -c "ip link set lo up && mount --bind $S/resolv.conf /etc/resolv.conf && getent -s hosts:resolve ahosts www.google.com | awk '{print \$1}' | sort -u | wc -l"
```

The first printed `lo` alone, `nameserver 127.0.0.1`, `files exit 2`, 24 lines, and `resolve exit
0`; the second printed 8. The scratch directories' contents under [Second host](#second-host) came
from:

```shell
find "$S/xdg-empty" "$S/xdg-control" -maxdepth 3
```

The second host's refused hosts under [Second host](#second-host) came from every result file's
`guardProxyLog`:

```shell
cd "$S/out" && node -e '
const fs = require("fs"); const all = new Map()
for (const f of fs.readdirSync(".").filter((f) => f.startsWith("result-") && f.endsWith(".json"))) { const r = JSON.parse(fs.readFileSync(f, "utf8")); for (const l of r.guardProxyLog || []) { if (!/refused$/.test(l)) continue; const hp = l.replace(/ refused$/, ""); if (!all.has(hp)) all.set(hp, new Set()); all.get(hp).add(f.replace(/^result-|\.json$/g, "")) } }
for (const [k, v] of [...all].sort()) console.log(k, v.size, [...v].slice(0, 3).join(","))'
```

### The Windows run

The Windows host ran a copy of the script above, made by this port script from the script as
printed here (`python port.py probe.mjs probe-win.mjs`):

```python
# Makes probe-win.mjs from the probe as the spec prints it: Windows process, socket, screen and
# discovery reads in place of /proc, X11 and the Linux path table. Every change is listed here.
import sys

src, dst = sys.argv[1], sys.argv[2]
s = open(src, encoding='utf8').read()


def sub(old, new, count=1):
    global s
    n = s.count(old)
    assert n == count, (n, old[:80])
    s = s.replace(old, new)


# 1. The three installed browsers.
sub("""const EXES = {
  chrome: '/usr/bin/google-chrome',
  cft: path.join(os.homedir(), '.cache/ms-playwright/chromium-1228/chrome-linux64/chrome'),
  chromium: '/usr/bin/chromium' // Arch's launcher, which starts /usr/lib/chromium/chromium
}""", """const EXES = {
  chrome: 'C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe',
  edge: 'C:\\\\Program Files (x86)\\\\Microsoft\\\\Edge\\\\Application\\\\msedge.exe',
  brave: 'C:\\\\Program Files\\\\BraveSoftware\\\\Brave-Browser\\\\Application\\\\brave.exe'
}""")
sub("const OUT = process.env.PROBE_OUT || '/tmp/p1828/out'", "const OUT = process.env.PROBE_OUT")

# 2. Processes and listening sockets through CIM and Get-NetTCPConnection (as the P7 runbook did).
start = s.index('function procs(profile) {')
end = s.index("const XKEYS = `")
end = s.index('const xkeys = ', end)
end = s.index('\n', end) + 1
s = s[:start] + r"""const psRun = (script) => { const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 60000 }); return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() } }
function cimProcs() {
  const r = psRun("Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; ppid = $_.ParentProcessId; exe = $_.ExecutablePath; cmd = $_.CommandLine } } | ConvertTo-Json -Compress")
  if (r.status !== 0 || !r.out) return []
  const j = JSON.parse(r.out)
  return Array.isArray(j) ? j : [j]
}
function procs(profile) {
  // Chrome passes the profile to its children quoted, so match the path as text.
  return cimProcs().filter((p) => p.cmd.includes(profile)).map((p) => ({ pid: p.pid, type: (/--type=(\S+)/.exec(p.cmd) || [null, 'browser'])[1], state: 'R', pipe: p.cmd.includes('--remote-debugging-pipe'), exe: p.exe, cmd: p.cmd }))
}
function listeners(pids) {
  const r = psRun(`$p = @(${pids.join(',') || '0'}); Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $p -contains $_.OwningProcess } | ForEach-Object { '{0}:{1}' -f $_.LocalAddress, $_.LocalPort }`)
  return { sockets: 'not counted on Windows', tcpListen: r.out.split('\n').map((l) => l.trim()).filter(Boolean), unixListen: 'not read on Windows', status: r.status }
}
const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const py = (code, args) => { const r = spawnSync('python', ['-P', '-c', code, ...args], { encoding: 'utf8', timeout: 30000 }); return r.status === 0 ? r.stdout.trim() : 'python error: ' + (r.stderr || '').slice(-300) }
// The browser's own top-level windows only, not the desktop: the largest visible window of its processes.
const WINSHOT = `import sys, ctypes, ctypes.wintypes as w
from PIL import ImageGrab
ctypes.windll.shcore.SetProcessDpiAwareness(2)
pids = set(int(p) for p in sys.argv[2].split(',') if p)
u = ctypes.windll.user32
found = []
def cb(h, l):
    pid = w.DWORD(); u.GetWindowThreadProcessId(h, ctypes.byref(pid))
    if pid.value in pids and u.IsWindowVisible(h):
        r = w.RECT(); u.GetWindowRect(h, ctypes.byref(r))
        if r.right - r.left > 200 and r.bottom - r.top > 200: found.append((h, (r.left, r.top, r.right, r.bottom)))
    return True
u.EnumWindows(ctypes.WINFUNCTYPE(ctypes.c_bool, w.HWND, w.LPARAM)(cb), 0)
if not found:
    print('no window'); sys.exit(0)
h, box = max(found, key=lambda f: (f[1][2] - f[1][0]) * (f[1][3] - f[1][1]))
u.SetForegroundWindow(h)
import time; time.sleep(0.5)
im = ImageGrab.grab(bbox=box, all_screens=True)
im.save(sys.argv[1])
print(im.size)`
let SHOT_PROFILE = null
const xshot = (name) => { const f = path.join(OUT, name + '.png'); const pids = SHOT_PROFILE ? procs(SHOT_PROFILE).map((p) => p.pid) : []; return { file: f, size: py(WINSHOT, [f, pids.join(',')]) } }
const xkeys = (...combos) => 'not sent: no key injection on this host'
""" + s[end:]

# The screenshot follows the most recent launch.
sub("  launched.push({ child, profile })", "  launched.push({ child, profile })\n  SHOT_PROFILE = profile")

# 3. Image and PDF readers: Windows paths, and no pypdf on this host.
sub("    out[f.split('/')[-1]] =", "    out[f.replace('\\\\\\\\', '/').split('/')[-1]] =")
sub("    out.pdf = { ok: true, bytes: Buffer.from(r.data, 'base64').length, parsed: py(PDF, [f]) }",
    "    const raw = Buffer.from(r.data, 'base64').toString('latin1')\n    out.pdf = { ok: true, bytes: Buffer.from(r.data, 'base64').length, parsed: 'pypdf not installed', pageObjects: (raw.match(/\\/Type\\s*\\/Page(?!s)/g) || []).length, mediaBox: (/\\/MediaBox\\s*\\[([^\\]]*)\\]/.exec(raw) || [null, null])[1], imageXObjects: (raw.match(/\\/Subtype\\s*\\/Image/g) || []).length }")

# 4. pipe: the executable and command line of each browser process from CIM.
sub("  out.browserProcesses = ps.filter((p) => p.type === 'browser').map((p) => ({ exe: fs.readlinkSync(`/proc/${p.pid}/exe`), argv: fs.readFileSync(`/proc/${p.pid}/cmdline`, 'utf8').split('\\0').filter(Boolean) }))",
    "  out.browserProcesses = ps.filter((p) => p.type === 'browser').map((p) => ({ exe: p.exe, cmd: p.cmd.replace(b.profile, '<profile>') }))")

# 5. p8: the restart typed into the address bar needs key presses, so it does not run.
start = s.index("  // A restart from inside the browser: chrome://restart typed into the address bar.")
end = s.index("  return out\n}", start)
s = s[:start] + "  out.restart = 'not run: it types chrome://restart into the address bar, and this host injects no keys'\n" + s[end:]

# 6. seed: the third launch's process from CIM, with its children.
sub("  const thirdProc = (() => { try { return { cmd: fs.readFileSync(`/proc/${third.pid}/cmdline`, 'utf8').replace(/\\0/g, ' ').replace(profile, '<profile>').slice(0, 160), state: fs.readFileSync(`/proc/${third.pid}/stat`, 'utf8').split(') ')[1][0], wchan: fs.readFileSync(`/proc/${third.pid}/wchan`, 'utf8'), children: fs.readFileSync(`/proc/${third.pid}/task/${third.pid}/children`, 'utf8').trim() } } catch (e) { return short(e) } })()",
    "  const thirdProc = (() => { const all = cimProcs(); const me = all.find((p) => p.pid === third.pid); return { alive: Boolean(me), cmd: me ? me.cmd.replace(profile, '<profile>').slice(0, 160) : null, children: all.filter((p) => p.ppid === third.pid).map((p) => (/--type=(\\S+)/.exec(p.cmd) || [null, 'browser'])[1]) } })()")

# 7. keystore and safestorage: Windows has no XDG session; getSelectedStorageBackend is Linux-only.
sub("  try { out.prefix = safeStorage.encryptString('invented fixture').subarray(0, 3).toString('latin1') } catch (e) { out.prefix = 'error ' + short(e) }",
    "  try { out.prefix = safeStorage.encryptString('invented fixture').subarray(0, 3).toString('latin1') } catch (e) { out.prefix = 'error ' + short(e) }\n  out.platform = process.platform")
sub("  out.backend = safeStorage.getSelectedStorageBackend()",
    "  try { out.backend = safeStorage.getSelectedStorageBackend() } catch (e) { out.backend = 'error ' + short(e) }")

# 8. discover: the Windows install locations Birdbrain's discovery reads, App Paths, and PATH.
start = s.index("CONFIGS.discover = async () => {")
end = s.index("// P18:", start)
s = s[:start] + r"""CONFIGS.discover = async () => {
  const rels = ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe', 'BraveSoftware\\Brave-Origin\\Application\\brave.exe', 'Chromium\\Application\\chrome.exe']
  const roots = ['LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)']
  const table = {}
  for (const root of roots) for (const rel of rels) { const f = path.join(process.env[root] || '', rel); table[`%${root}%\\${rel}`] = fs.existsSync(f) }
  const names = ['chrome.exe', 'msedge.exe', 'brave.exe']
  const appPaths = {}
  for (const hive of ['HKLM', 'HKCU']) for (const n of names) { const r = spawnSync('reg', ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${n}`, '/ve'], { encoding: 'utf8' }); appPaths[`${hive} ${n}`] = r.status === 0 ? (/REG_SZ\s+(.*)/.exec(r.stdout) || [null, '?'])[1].trim() : null }
  const where = Object.fromEntries(names.map((n) => { const r = spawnSync('where', [n], { encoding: 'utf8' }); return [n, r.status === 0 ? r.stdout.trim().split(/\r?\n/) : null] }))
  return { table, appPaths, onPath: where }
}

""" + s[end:]

# 9. mhtml-compare: the Windows browsers' files.
sub("'mhtml-cft-nofieldtrial.mhtml', 'mhtml-chromium.mhtml']", "'mhtml-cft-nofieldtrial.mhtml', 'mhtml-chromium.mhtml', 'mhtml-edge.mhtml', 'mhtml-brave.mhtml']")

open(dst, 'w', encoding='utf8').write(s)
print('ok', len(s))
```

The batch, run from the repository root in PowerShell 7 on 2026-11-05. `run.ps1` runs one
configuration and appends `exit <code> <arguments>` to `batch.out`; `N` runs it under
`ELECTRON_RUN_AS_NODE=1` and `M` in Electron's main process:

```powershell
# Runs one probe configuration and appends "exit <code> <args>" to batch.out. Run from the repository root.
param([string]$Mode, [string[]]$ProbeArgs, [hashtable]$Env = @{})
$S = '<S>'
$E = '<repository>\node_modules\electron\dist\electron.exe'
$env:PROBE_OUT = "$S\out"
New-Item -ItemType Directory -Force "$S\out", "$S\logs" | Out-Null
# Inherited from the agent's parent process; with it set, Edge relaunches itself and drops the pipe.
Remove-Item Env:__COMPAT_LAYER -ErrorAction SilentlyContinue
foreach ($k in $Env.Keys) { Set-Item "Env:$k" $Env[$k] }
$all = @("`"$S\probe-win.mjs`"") + $ProbeArgs
if ($Mode -eq 'N') { $env:ELECTRON_RUN_AS_NODE = '1' } else { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue; $all = @('--no-sandbox') + $all }
$tag = ($Mode + ' ' + ($ProbeArgs -join ' '))
$log = "$S\logs\" + ([System.BitConverter]::ToString([System.Security.Cryptography.MD5]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($tag))).Replace('-', '').Substring(0, 10)) + '.log'
$p = Start-Process -FilePath $E -ArgumentList $all -RedirectStandardOutput $log -RedirectStandardError "$log.err" -PassThru -Wait -NoNewWindow
foreach ($k in $Env.Keys) { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
"exit $($p.ExitCode) $tag" | Tee-Object -Append "$S\batch.out"
Get-ChildItem $env:TEMP -Directory -Filter 'p1828-*' -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
```

```powershell
# The Windows batch: every configuration this host can run without key presses or a network namespace.
$S = '<S>'
Set-Location '<repository>'
function run($mode, [string[]]$a, $envs = @{}) { & "$S\run.ps1" -Mode $mode -ProbeArgs $a -Env $envs }
$X = @('--probe-guard', '--probe-resume=pipeline')
$PORTS = @{ PROBE_PORT_A = '18281'; PROBE_PORT_B = '18282' }
foreach ($b in 'chrome', 'edge', 'brave') {
  $BR = "--probe-browser=$b"
  run N (@('pipe') + $X + $BR)
  run N (@('page-reads') + $X + $BR)
  run N (@('artifacts') + $X + $BR) $PORTS
  foreach ($d in 'none', 'enable', 'configure') { run N (@('popups') + $X + $BR + "--probe-variant=$d") }
  foreach ($r in 'await', 'pipeline') { run N @('newtabs', '--probe-guard', $BR, "--probe-variant=$r", '--probe-timeout=280000') }
  run N (@('frames') + $X + $BR)
  run N (@('sw') + $X + $BR)
  run N (@('bfcache') + $X + $BR)
  run N (@('speculation') + $X + $BR)
  run N (@('speculation') + $X + $BR + '--probe-variant=diag')
  run N (@('order') + $X + $BR)
  run N (@('p8') + $X + $BR)
  run N (@('seed') + $X + $BR)
  foreach ($v in 'prewritten', 'control') { run N (@('prefs') + $X + $BR + "--probe-variant=$v") }
  foreach ($v in 'none', 'policy', 'force') { run N (@('webrtc') + $X + $BR + "--probe-variant=$v") }
  run N (@('devtools') + $X + $BR + '--probe-variant=cdp')
  run N (@('keystore') + $X + $BR + '--probe-tag=host')
  run M (@('bodies') + $X + $BR + @('--probe-mode=none', '--probe-timeout=580000'))
  run M (@('bodies') + $X + $BR + @('--probe-mode=eager', '--probe-timeout=580000'))
  run M (@('bodies') + $X + $BR + @('--probe-mode=capture', '--probe-sites=same', '--probe-timeout=580000'))
  run M (@('bodies') + $X + $BR + @('--probe-mode=capture', '--probe-sites=cross', '--probe-timeout=580000'))
  foreach ($d in 'enable', 'configure') { run M (@('bodies') + $X + $BR + @('--probe-mode=capture', '--probe-sites=cross', "--probe-durable=$d", '--probe-timeout=580000')) }
  run N (@('electron-ws') + $X + $BR)
  run M (@('electron-ws') + $X + $BR)
}
run M @('electron-mhtml') $PORTS
run N @('mhtml-compare')
run N @('discover')
run M @('safestorage', '--probe-tag=host')
'done' | Add-Content "$S\batch.out"
```
