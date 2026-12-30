// Runs the Playwright suite, under xvfb-run on a Linux machine with no display or on request.
//
// The suite launches Electron, which needs a display. Without one it stops with "Missing X
// server or $DISPLAY", which reads like a broken build. With a display, and on macOS and
// Windows, Playwright starts directly with the environment unchanged.
//
// --virtual uses xvfb-run on a Linux desktop too, so the app's windows stay off the desktop and
// the desktop's window manager and focus cannot fail a spec.
//
// Usage: node scripts/test-e2e.mjs [--virtual] [<playwright test argument>...]

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// The package's entry point under Node, because the .bin shim is a .cmd file on Windows, which
// only starts through a shell.
const PLAYWRIGHT_CLI = join('node_modules', '@playwright', 'test', 'cli.js')

const XVFB_MISSING =
  'test:e2e: the E2E tests need a display, and this machine has neither a display nor xvfb-run.\n' +
  'Install xvfb-run (package xvfb on Debian and Ubuntu, xorg-server-xvfb on Arch), ' +
  'or set DISPLAY to a running X server.'

const VIRTUAL_MISSING =
  'test:e2e: --virtual needs xvfb-run. Install it (package xvfb on Debian and Ubuntu, ' +
  'xorg-server-xvfb on Arch), or leave --virtual out to use the desktop.'

const VIRTUAL_UNSUPPORTED = 'test:e2e: --virtual works on Linux only, where xvfb-run exists.'

// Xvfb is an X server, so Electron must not follow an inherited Wayland session: its type, or
// the socket WAYLAND_DISPLAY names, which would put the windows on the desktop. A shell hosted by
// an Electron app can carry ELECTRON_RUN_AS_NODE, which starts the app as plain Node.
const virtualDisplayEnv = (env) => {
  const wrapped = { ...env, XDG_SESSION_TYPE: 'x11' }
  delete wrapped.WAYLAND_DISPLAY
  delete wrapped.ELECTRON_RUN_AS_NODE
  return wrapped
}

// Returns the exit code. `spawn` has spawnSync's shape, so a test can stand in for it.
export const run = (
  argv,
  {
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    spawn = spawnSync,
    stderr = console.error
  } = {}
) => {
  const virtual = argv.includes('--virtual')
  if (virtual && platform !== 'linux') {
    stderr(VIRTUAL_UNSUPPORTED)
    return 1
  }
  const wrap = virtual || (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY)
  const playwright = [
    execPath,
    PLAYWRIGHT_CLI,
    'test',
    ...argv.filter((argument) => argument !== '--virtual')
  ]
  const [command, ...args] = wrap ? ['xvfb-run', '--auto-servernum', ...playwright] : playwright
  const result = spawn(command, args, {
    stdio: 'inherit',
    env: wrap ? virtualDisplayEnv(env) : env
  })
  if (result.error) {
    stderr(
      wrap && result.error.code === 'ENOENT'
        ? virtual
          ? VIRTUAL_MISSING
          : XVFB_MISSING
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
