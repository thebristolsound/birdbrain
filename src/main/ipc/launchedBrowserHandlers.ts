import {
  BROWSER_CONNECTIONS,
  PASSIVE_CAPTURE_RULES,
  type BrowserConnection,
  type LaunchedBrowserLeftover,
  type LaunchedBrowserOption,
  type PassiveCaptureRule
} from '@shared/types'
import { EgressUnavailableError } from '@main/services/egress'
import * as settings from '@main/services/settings'
import {
  checkChosenExecutable,
  listLaunchableBrowsers,
  savedChoiceRefusal,
  type ChosenExecutableCheck
} from '@main/services/launchedBrowser/discovery'
import type { LaunchedBrowserService } from '@main/services/launchedBrowser/service'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'
import type { OpenDialog } from '@main/ipc/ports'

// The refusal codes for an executable the Operator picks that a launch would not start.
const CHOSEN_EXECUTABLE_REFUSALS: Readonly<
  Record<Extract<ChosenExecutableCheck, { ok: false }>['code'], string>
> = {
  'not-executable': 'EXECUTABLE_NOT_RUNNABLE',
  script: 'EXECUTABLE_IS_SCRIPT',
  unrecognized: 'EXECUTABLE_UNRECOGNIZED',
  unsupported: 'EXECUTABLE_UNSUPPORTED'
}

// The Capture Session panel's own window (`1g`), which index.ts creates and closes.
export interface PopOutWindowControls {
  // Opens the window, or shows it when it is already open; true once it is out.
  open(): boolean
  // show() alone: whether the window comes in front of the browser is the desktop's decision.
  show(): void
  dock(): void
  isOpen(): boolean
}

export const NO_POP_OUT: PopOutWindowControls = {
  open: () => false,
  show: () => {},
  dock: () => {},
  isOpen: () => false
}

// A launch failure that carries a code reaches the renderer as a refusal with its message. A
// throw with no code is a defect, and stays one.
function launchRefusal(err: unknown): unknown {
  if (err instanceof EgressUnavailableError) {
    return new IpcFailure(err.message, 'EGRESS_UNAVAILABLE')
  }
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown }
  return typeof code === 'string' && typeof message === 'string'
    ? new IpcFailure(message, code)
    : err
}

export interface LaunchedBrowserPorts {
  dialog: OpenDialog
  launchedBrowser: Pick<
    LaunchedBrowserService,
    'status' | 'launch' | 'cancelLaunch' | 'endCaptureSession' | 'capture'
  >
  checkLeftoverBrowsers?: () => LaunchedBrowserLeftover[]
  popOut?: PopOutWindowControls
}

type LaunchedBrowserChannel =
  | 'launchedBrowser:list'
  | 'launchedBrowser:chosenRefusal'
  | 'launchedBrowser:chooseExecutable'
  | 'launchedBrowser:status'
  | 'launchedBrowser:launch'
  | 'launchedBrowser:cancelLaunch'
  | 'launchedBrowser:endSession'
  | 'launchedBrowser:checkLeftovers'
  | 'launchedBrowser:popOut'
  | 'launchedBrowser:showPopOut'
  | 'launchedBrowser:dock'
  | 'launchedBrowser:popOutState'
  | 'launchedBrowser:capture'

export function launchedBrowserHandlers({
  dialog,
  launchedBrowser,
  checkLeftoverBrowsers = () => [],
  popOut = NO_POP_OUT
}: LaunchedBrowserPorts): IpcHandlers<LaunchedBrowserChannel> {
  const launchableBrowsers = (): LaunchedBrowserOption[] => {
    const { launchedBrowserExecutable, launchedBrowserVersions } = settings.getSettings()
    return listLaunchableBrowsers(launchedBrowserExecutable, launchedBrowserVersions)
  }

  return {
    'launchedBrowser:list': () => launchableBrowsers(),

    'launchedBrowser:chosenRefusal': () =>
      savedChoiceRefusal(settings.getSettings().launchedBrowserExecutable),

    'launchedBrowser:chooseExecutable': async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: 'Choose a browser',
        properties: ['openFile']
      })
      if (canceled || filePaths.length === 0) return null
      const check = checkChosenExecutable(filePaths[0])
      if (!check.ok) throw new IpcFailure(check.message, CHOSEN_EXECUTABLE_REFUSALS[check.code])
      const { executablePath } = check.browser
      settings.setLaunchedBrowserExecutable(executablePath)
      return (
        launchableBrowsers().find((browser) => browser.executablePath === executablePath) ?? null
      )
    },

    'launchedBrowser:status': () => launchedBrowser.status(),

    'launchedBrowser:launch': async (_, executablePath, options) => {
      const connection = (options as { connection?: unknown } | null | undefined)?.connection
      if (!BROWSER_CONNECTIONS.some((known) => known === connection)) {
        throw new IpcFailure('The launch named no known browser connection.', 'BAD_REQUEST')
      }
      // An unknown rule is refused, never run as off.
      const { personaId, passive } = options as { personaId?: string; passive?: unknown }
      if (passive !== undefined && !PASSIVE_CAPTURE_RULES.some((known) => known === passive)) {
        throw new IpcFailure('The launch named no known passive capture rule.', 'BAD_REQUEST')
      }
      const browser = launchableBrowsers().find((found) => found.executablePath === executablePath)
      if (!browser) {
        throw new IpcFailure(
          'Birdbrain no longer finds that browser. Choose it again in Settings → Capture.',
          'BROWSER_NOT_FOUND'
        )
      }
      try {
        return await launchedBrowser.launch(browser, {
          connection: connection as BrowserConnection,
          ...(personaId === undefined ? {} : { personaId }),
          ...(passive === undefined ? {} : { passive: passive as PassiveCaptureRule })
        })
      } catch (err) {
        throw launchRefusal(err)
      }
    },

    'launchedBrowser:cancelLaunch': () => {
      launchedBrowser.cancelLaunch()
      return launchedBrowser.status()
    },

    'launchedBrowser:endSession': async () => {
      await launchedBrowser.endCaptureSession()
      return launchedBrowser.status()
    },

    'launchedBrowser:checkLeftovers': () => checkLeftoverBrowsers(),

    // The panel pops out beside an open browser only: a closing one is about to take it back.
    'launchedBrowser:popOut': () =>
      launchedBrowser.status().state === 'open' ? popOut.open() : false,
    'launchedBrowser:showPopOut': () => popOut.show(),
    'launchedBrowser:dock': () => popOut.dock(),
    'launchedBrowser:popOutState': () => popOut.isOpen(),

    // A clicked Capture (#1832). The panel names the tab before the click; main checks the tab's
    // refusals again and captures the page the tab holds when the Capture starts.
    'launchedBrowser:capture': async (_, targetId, request) => {
      if (typeof targetId !== 'string' || targetId === '') {
        throw new IpcFailure('No tab was named.', 'BAD_REQUEST')
      }
      try {
        return await launchedBrowser.capture(targetId, {
          scrollToLoad: request?.scrollToLoad === true
        })
      } catch (err) {
        throw launchRefusal(err)
      }
    }
  }
}
