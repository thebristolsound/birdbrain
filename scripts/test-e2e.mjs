// Runs the Playwright suite, under xvfb-run on a Linux machine with no display.
//
// The suite launches Electron, which needs a display. Without one it stops with "Missing X
// server or $DISPLAY", which reads like a broken build. With a display, and on macOS and
// Windows, Playwright starts directly with the environment unchanged.
//
// --virtual treats a Linux desktop as a machine with no display, so the app's windows stay off it.
//
// Usage: node scripts/test-e2e.mjs [--virtual] [<playwright test argument>...]

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// The package's entry point under Node, because the .bin shim is a .cmd file on Windows, which
// only starts through a shell.
const PLAYWRIGHT_CLI = join('node_modules', '@playwright', 'test', 'cli.js')

const XVFB_MISSING =
  'test:e2e: the E2E tests need a display. This run has none, and xvfb-run is not installed.\n' +
  'Install xvfb-run (package xvfb on Debian and Ubuntu, xorg-server-xvfb on Arch), ' +
  'or set DISPLAY to a running X server and leave out --virtual.'

// Set here because the default is the distribution's. On Arch it is 640x480, which is smaller
// than the app's window, and specs that draw or drag on the page fail there.
const SCREEN = '--server-args=-screen 0 1280x1024x24'

// Xvfb is an X server, so Electron must not follow an inherited Wayland session type. A shell
// hosted by an Electron app can carry ELECTRON_RUN_AS_NODE, which starts the app as plain Node.
const virtualDisplayEnv = (env) => {
  const wrapped = { ...env, XDG_SESSION_TYPE: 'x11' }
  delete wrapped.ELECTRON_RUN_AS_NODE
  return wrapped
}

// Returns the exit code. `spawn` has spawnSync's shape, so a test can stand in for it.
export const run = (
  argv,
  {
    env: inherited = process.env,
    platform = process.platform,
    execPath = process.execPath,
    spawn = spawnSync,
    stderr = console.error
  } = {}
) => {
  const virtual = argv.includes('--virtual')
  if (virtual && platform !== 'linux') {
    stderr('test:e2e: --virtual works on Linux only, where xvfb-run exists.')
    return 1
  }
  const env = { ...inherited }
  if (virtual) {
    delete env.DISPLAY
    delete env.WAYLAND_DISPLAY
  }
  const headless = platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY
  const playwright = [
    execPath,
    PLAYWRIGHT_CLI,
    'test',
    ...argv.filter((arg) => arg !== '--virtual')
  ]
  const [command, ...args] = headless
    ? ['xvfb-run', '--auto-servernum', SCREEN, ...playwright]
    : playwright
  const result = spawn(command, args, {
    stdio: 'inherit',
    env: headless ? virtualDisplayEnv(env) : env
  })
  if (result.error) {
    stderr(
      headless && result.error.code === 'ENOENT'
        ? XVFB_MISSING
        : `test:e2e: cannot start ${command}: ${result.error.message}`
    )
    return 1
  }
  // A null status means a signal ended the run, which is a failure.
  return result.status ?? 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run(process.argv.slice(2))
}
