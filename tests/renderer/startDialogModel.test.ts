import { describe, expect, it } from 'vitest'
import type { KnownEgress } from '@shared/types'
import {
  NO_BROWSER_REFUSAL,
  PASSIVE_CHOICES,
  PASSIVE_LABEL,
  PORT_MODE_TIP,
  busyRefusal,
  egressName,
  launchSteps,
  passiveControl,
  passiveRuleOf,
  portModeControl,
  refusalFor,
  sessionConnectionOf
} from '@renderer/components/launchedBrowser/startDialogModel'

const PROXY: KnownEgress = {
  kind: 'proxy',
  proxyUrl: 'socks5://127.0.0.1:1080',
  label: 'Harbor relay'
}
const DIRECT: KnownEgress = { kind: 'direct' }
const BROWSER = {
  family: 'chrome' as const,
  label: 'Google Chrome',
  caseId: 'case-1',
  version: null,
  connection: 'pipe' as const,
  extensionWarnings: [],
  sessionStartedAt: null,
  tabs: []
}

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

describe('egressName', () => {
  it('names a routed Egress by kind and label, and Direct alone', () => {
    expect(egressName(PROXY)).toBe('Proxy · Harbor relay')
    expect(egressName({ kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9050', label: 'Tor' })).toBe(
      'Tor · Tor'
    )
    expect(egressName(DIRECT)).toBe('Direct')
  })

  // The label can be saved empty (`src/shared/schemas.ts`).
  it('names an Egress with no label by its kind alone', () => {
    expect(egressName({ ...PROXY, label: '' })).toBe('Proxy')
    expect(egressName({ kind: 'tor', proxyUrl: 'socks5://127.0.0.1:9050', label: '' })).toBe('Tor')
  })
})

// States 1 to 4 (`1j`), with the message main sent where it names what was reported.
describe('refusalFor', () => {
  it('names the browser that did not answer on its pipe, with the message main sent', () => {
    const message = 'Google Chrome did not answer within 20 seconds, so Birdbrain closed it.'
    expect(refusalFor(coded(message, 'BROWSER_NO_CONNECTION'), 'Google Chrome', PROXY)).toEqual({
      state: 2,
      title: "Google Chrome didn't respond",
      detail: `${message} A setting on this computer may be blocking it.`
    })
  })

  it.each(['EGRESS_PROXY_UNREACHABLE', 'EGRESS_PROXY_INVALID'])(
    'names the Egress a %s refusal could not use, and where to fix it',
    (code) => {
      const message =
        'The Egress proxy socks5://127.0.0.1:1080 did not accept a connection (connect ' +
        'ECONNREFUSED).'
      expect(refusalFor(coded(message, code), 'Google Chrome', PROXY)).toEqual({
        state: 3,
        title: "Can't reach Proxy · Harbor relay",
        detail: `${message} Check the proxy in Settings → Network.`
      })
    }
  )

  it('names an unreachable Egress with no label by its kind alone', () => {
    const error = coded('The proxy did not answer.', 'EGRESS_PROXY_UNREACHABLE')
    expect(refusalFor(error, 'Google Chrome', { ...PROXY, label: '' }).title).toBe(
      "Can't reach Proxy"
    )
  })

  it('says only one launched browser can be open', () => {
    const error = coded(
      'Birdbrain runs one launched browser at a time, and Brave is already open.',
      'BROWSER_ALREADY_RUNNING'
    )
    expect(refusalFor(error, 'Google Chrome', PROXY)).toEqual({
      state: 4,
      title: 'A launched browser is already open'
    })
  })

  it.each(['BROWSER_UNRECOGNIZED', 'BROWSER_BELOW_FLOOR'])(
    'keeps what the browser reported for %s',
    (code) => {
      const message = 'Google Chrome reported Chrome/148.0.7778.97, older than 149.0.7827.55.'
      expect(refusalFor(coded(message, code), 'Google Chrome', PROXY)).toEqual({
        state: 1,
        title: 'Birdbrain closed Google Chrome',
        detail: message
      })
    }
  )

  it('sends the Operator back to Settings for a browser that is gone', () => {
    const message = 'Birdbrain no longer finds that browser. Choose it again in Settings → Capture.'
    expect(refusalFor(coded(message, 'BROWSER_NOT_FOUND'), 'Brave', DIRECT)).toEqual({
      state: 1,
      title: 'Browser not found',
      detail: message,
      settings: 'capture'
    })
  })

  it.each([
    'EGRESS_WEBRTC_CANDIDATE',
    'EGRESS_WEBRTC_UNCHECKED',
    'EGRESS_BYPASS',
    'EGRESS_UNWATCHED'
  ])('says a connection check closed the browser for %s', (code) => {
    const message = 'Google Chrome is not keeping WebRTC on the Egress proxy.'
    expect(refusalFor(coded(message, code), 'Google Chrome', PROXY)).toEqual({
      title: 'Browser closed by a connection check',
      detail: message
    })
  })

  it.each([
    ['PERSONA_NOT_FOUND', 'Persona not found'],
    ['PERSONA_PROFILE_IN_USE', "The Persona's browser profile looks to be in use"]
  ])('names the Persona refusal %s, with the reason main sent', (code, title) => {
    const message =
      "Harbor Desk's browser profile looks to be in use by a Google Chrome from an earlier " +
      'launch. Close it if it is open, then launch again.'
    expect(refusalFor(coded(message, code), 'Google Chrome', DIRECT)).toEqual({
      title,
      detail: message
    })
  })

  it('points an unreadable Egress at the Network tab', () => {
    const error = coded('The Egress setting could not be read', 'EGRESS_UNAVAILABLE')
    expect(refusalFor(error, 'Google Chrome', DIRECT)).toEqual({
      title: 'Birdbrain could not read the Egress setting',
      detail: 'Choose an Egress in Settings → Network.'
    })
  })

  it('passes any other failure on with its message', () => {
    const message = 'Google Chrome could not be started: spawn EACCES'
    expect(refusalFor(coded(message, 'BROWSER_SPAWN_FAILED'), 'Google Chrome', DIRECT)).toEqual({
      title: 'The launch failed',
      detail: message
    })
    expect(refusalFor(new Error('IPC result is missing its envelope'), 'Brave', DIRECT)).toEqual({
      title: 'The launch failed',
      detail: 'IPC result is missing its envelope'
    })
    expect(refusalFor('gone', 'Brave', DIRECT)).toEqual({
      title: 'The launch failed',
      detail: 'gone'
    })
  })
})

describe('the refusals shown before a launch', () => {
  it('has state 1 for no browser at all', () => {
    expect(NO_BROWSER_REFUSAL).toEqual({
      state: 1,
      title: 'No supported browser found',
      detail: 'Choose one in Settings → Capture.',
      settings: 'capture'
    })
  })

  it('has state 4 while another launched browser is starting, open or closing', () => {
    expect(busyRefusal({ state: 'open', browser: BROWSER })).toEqual({
      state: 4,
      title: 'A launched browser is already open'
    })
    expect(busyRefusal({ state: 'starting', browser: BROWSER, step: 'browser' })).toEqual({
      state: 4,
      title: 'A launched browser is starting'
    })
    expect(busyRefusal({ state: 'closing', browser: BROWSER })).toEqual({
      state: 4,
      title: 'A launched browser is closing'
    })
  })

  // A closed browser leaves its Capture Session running, and launching again joins it.
  it('has none with no browser, or one that has closed', () => {
    expect(busyRefusal({ state: 'none' })).toBeNull()
    expect(busyRefusal({ state: 'closed', browser: BROWSER })).toBeNull()
    expect(busyRefusal(undefined)).toBeNull()
  })
})

// The checklist (`1e`): what is done, what runs now, and what is left.
describe('launchSteps', () => {
  it('lists the proxy, the browser and the first tab for a routed Egress', () => {
    expect(launchSteps(PROXY, 'browser')).toEqual([
      { step: 'proxy', progress: 'done', text: 'Proxy · Harbor relay is reachable' },
      { step: 'browser', progress: 'current', text: 'Starting the browser' },
      { step: 'first-tab', progress: 'pending', text: 'Check the connection on the first tab' }
    ])
    expect(launchSteps(PROXY, 'proxy').map(({ text }) => text)).toEqual([
      'Reaching Proxy · Harbor relay',
      'Start the browser',
      'Check the connection on the first tab'
    ])
    expect(launchSteps(PROXY, 'first-tab').map(({ text }) => text)).toEqual([
      'Proxy · Harbor relay is reachable',
      'Browser started',
      'Checking the connection on the first tab'
    ])
  })

  it('names an Egress with no label by its kind alone', () => {
    const tor = { kind: 'tor' as const, proxyUrl: 'socks5://127.0.0.1:9050', label: '' }
    expect(launchSteps(tor, 'proxy')[0].text).toBe('Reaching Tor')
    expect(launchSteps(tor, 'browser')[0].text).toBe('Tor is reachable')
  })

  it('marks every step done once the browser is open', () => {
    expect(launchSteps(PROXY, 'open')).toEqual([
      { step: 'proxy', progress: 'done', text: 'Proxy · Harbor relay is reachable' },
      { step: 'browser', progress: 'done', text: 'Browser started' },
      { step: 'first-tab', progress: 'done', text: 'First tab checked' }
    ])
  })

  it('has only the browser to start while the Egress is Direct', () => {
    expect(launchSteps(DIRECT, 'browser')).toEqual([
      { step: 'browser', progress: 'current', text: 'Starting the browser' }
    ])
  })
})

// State 17 (ADR-0034, amended 2026-12-01).
describe('portModeControl', () => {
  it('is off by default for a launch that starts a Capture Session', () => {
    expect(portModeControl({ state: 'none' }, false, false)).toEqual({
      checked: false,
      joined: false
    })
  })

  it('is on once the Operator turns it on, while the launch starts the session', () => {
    expect(portModeControl({ state: 'none' }, false, true)).toEqual({
      checked: true,
      joined: false
    })
    // A session the extension started has no connection yet: the first launch sets it.
    expect(portModeControl({ state: 'none' }, true, true)).toEqual({
      checked: true,
      joined: false
    })
  })

  it("shows a joined session's mode, whatever the Operator chose", () => {
    const closedPort = {
      state: 'closed' as const,
      browser: { ...BROWSER, connection: 'port' as const }
    }
    expect(portModeControl(closedPort, true, false)).toEqual({ checked: true, joined: true })
    const closedPipe = { state: 'closed' as const, browser: BROWSER }
    expect(portModeControl(closedPipe, true, true)).toEqual({ checked: false, joined: true })
    expect(portModeControl({ state: 'none', sessionConnection: 'port' }, true, false)).toEqual({
      checked: true,
      joined: true
    })
  })

  it('ignores a connection left in the status once no session runs', () => {
    expect(portModeControl({ state: 'none', sessionConnection: 'port' }, false, false)).toEqual({
      checked: false,
      joined: false
    })
  })
})

describe('sessionConnectionOf', () => {
  it("reads the browser's connection, or the session's once no browser is open", () => {
    expect(sessionConnectionOf(undefined)).toBeUndefined()
    expect(sessionConnectionOf({ state: 'none' })).toBeUndefined()
    expect(sessionConnectionOf({ state: 'none', sessionConnection: 'pipe' })).toBe('pipe')
    expect(
      sessionConnectionOf({ state: 'open', browser: { ...BROWSER, connection: 'port' } })
    ).toBe('port')
  })
})

describe('the port mode tooltip', () => {
  // The feasibility assessment cut the drawn clause: no source says another signal replaces it.
  it('keeps the drawn text without a claim that pages still see automation', () => {
    expect(PORT_MODE_TIP).not.toContain('which signal')
    expect(PORT_MODE_TIP).not.toContain('driven by software')
    expect(PORT_MODE_TIP).toBe(
      'Another process on this machine could connect to the port and take over the browser. ' +
        'The panel header shows ‘Port mode’ for the whole Capture Session.'
    )
  })
})

describe('refusalFor, the browser started', () => {
  it("does not say it closed the browser when the port's listener was not that browser", () => {
    const message =
      'Google Chrome could not be confirmed on port 9333: the listener named no browser process, ' +
      'so Birdbrain stopped the launch.'
    expect(refusalFor(coded(message, 'BROWSER_PORT_NOT_OURS'), 'Google Chrome', DIRECT)).toEqual({
      title: 'The launch failed',
      detail: message
    })
  })

  it.each(['BROWSER_SWITCHES_ADDED', 'BROWSER_SWITCHES_UNCHECKED'])(
    "names the browser it closed over its switches, with main's message: %s",
    (code) => {
      const message = 'Google Chrome started with more than the switches Birdbrain set: --x.'
      expect(refusalFor(coded(message, code), 'Google Chrome', DIRECT)).toEqual({
        title: 'Birdbrain closed Google Chrome',
        detail: message
      })
    }
  )

  it("keeps main's message when the session holds the other connection", () => {
    const message = 'This Capture Session uses port mode.'
    expect(
      refusalFor(coded(message, 'BROWSER_CONNECTION_MISMATCH'), 'Google Chrome', DIRECT)
    ).toEqual({ title: 'The Capture Session uses another connection', detail: message })
  })
})

// What the Capture Session captures without a click (#600). The rule a launch sends is signed onto
// each passive Capture's entry as `passiveRule`.
describe('passiveControl', () => {
  it('chooses nothing by default, and what the Operator picks for a launch that starts a session', () => {
    expect(passiveControl({ state: 'none' }, false, 'none')).toEqual({
      choice: 'none',
      joined: false
    })
    expect(passiveControl(undefined, false, 'every-page')).toEqual({
      choice: 'every-page',
      joined: false
    })
    // A session the extension started has no launch yet: the first launch sets the rule.
    expect(passiveControl({ state: 'none' }, true, 'selector-match')).toEqual({
      choice: 'selector-match',
      joined: false
    })
  })

  it("shows a joined session's rule, whatever the Operator chose", () => {
    const closed = {
      state: 'closed' as const,
      browser: { ...BROWSER, passive: 'selector-match' as const }
    }
    expect(passiveControl(closed, true, 'none')).toEqual({
      choice: 'selector-match',
      joined: true
    })
    expect(
      passiveControl(
        { state: 'none', sessionConnection: 'port', sessionPassive: 'every-page' },
        true,
        'none'
      )
    ).toEqual({ choice: 'every-page', joined: true })
    // The session's first launch named none.
    expect(passiveControl({ state: 'closed', browser: BROWSER }, true, 'every-page')).toEqual({
      choice: 'none',
      joined: true
    })
    expect(
      passiveControl({ state: 'none', sessionConnection: 'pipe' }, true, 'selector-match')
    ).toEqual({ choice: 'none', joined: true })
  })

  it('ignores a rule left in the status once no session runs', () => {
    expect(
      passiveControl(
        { state: 'none', sessionConnection: 'pipe', sessionPassive: 'every-page' },
        false,
        'none'
      )
    ).toEqual({ choice: 'none', joined: false })
  })
})

describe('passiveRuleOf', () => {
  it('sends each rule by its own name, and none for nothing', () => {
    expect(passiveRuleOf('every-page')).toBe('every-page')
    expect(passiveRuleOf('selector-match')).toBe('selector-match')
    expect(passiveRuleOf('none')).toBeUndefined()
  })
})

describe('the passive capture choices', () => {
  // Ruling 1 of 2026-12-13, in the design's order; the words for `every-page` are those of the list
  // of 2026-12-23 on #2361.
  it('are labelled and ordered as ruled, nothing first', () => {
    expect(PASSIVE_LABEL).toBe('Capture without a click')
    expect(PASSIVE_CHOICES).toEqual([
      { value: 'none', label: 'Nothing' },
      { value: 'every-page', label: 'Pages as they load, in the tab in front' },
      { value: 'selector-match', label: 'Pages a Selector matches' }
    ])
  })
})

describe('refusalFor, passive capture', () => {
  it.each([
    ['PASSIVE_CAPTURE_UNAVAILABLE', 'Passive capture is not available in this build.'],
    [
      'PASSIVE_RULE_MISMATCH',
      'This Capture Session captures nothing without a click, so a browser that joins it must ' +
        'do the same. Stop the Capture Session to change what it captures without a click.'
    ]
  ])("keeps main's message for %s", (code, message) => {
    expect(refusalFor(coded(message, code), 'Google Chrome', DIRECT)).toEqual({
      title: 'The launch failed',
      detail: message
    })
  })
})
