import { describe, it, expect, vi } from 'vitest'
import { createSessionService } from '@main/services/session'
import type { SessionStateEvent } from '@shared/ipc'

// A controllable clock keeps the heartbeat tests free of fake timers: the
// service reads `now()` on every check, so advancing the variable is enough.
function makeClock(start = 1_000_000) {
  let t = start
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms
    }
  }
}

function setup(overrides: Parameters<typeof createSessionService>[0] = {}) {
  const sessionChanges: SessionStateEvent[] = []
  const connectionChanges: boolean[] = []
  const clock = makeClock()
  const service = createSessionService({
    emitSessionChange: (s) => sessionChanges.push(s),
    emitExtensionConnection: (c) => connectionChanges.push(c),
    now: clock.now,
    ...overrides
  })
  return { service, sessionChanges, connectionChanges, clock }
}

describe('sessionService — state', () => {
  it('starts empty', () => {
    const { service } = setup()
    expect(service.snapshot()).toEqual({
      activeCaseId: null,
      sessionActive: false,
      captureCount: 0,
      extensionLastSeen: 0,
      startedAt: null
    })
  })

  it('activating a case notifies with the new case id', () => {
    const { service, sessionChanges } = setup()
    service.activateCase('case-1')
    expect(service.snapshot().activeCaseId).toBe('case-1')
    expect(sessionChanges).toEqual([
      { sessionActive: false, activeCaseId: 'case-1', captureCount: 0 }
    ])
  })

  it('start sets the session active and zeroes the capture count', () => {
    const { service, sessionChanges } = setup()
    service.activateCase('case-1')
    service.countCapture()
    service.start()

    expect(service.snapshot()).toMatchObject({ sessionActive: true, captureCount: 0 })
    expect(sessionChanges.at(-1)).toEqual({
      sessionActive: true,
      activeCaseId: 'case-1',
      captureCount: 0
    })
  })

  it('stop clears the active flag but keeps the case and count', () => {
    const { service } = setup()
    service.activateCase('case-1')
    service.start()
    service.countCapture()
    service.countCapture()
    service.stop()

    expect(service.snapshot()).toMatchObject({
      sessionActive: false,
      activeCaseId: 'case-1',
      captureCount: 2
    })
  })

  // Pre-refactor behaviour, deliberately preserved: the count changes without
  // a notification, so the renderer sees it on the next session change.
  it('counting a capture does not notify', () => {
    const { service, sessionChanges } = setup()
    service.activateCase('case-1')
    const before = sessionChanges.length
    service.countCapture()
    expect(service.snapshot().captureCount).toBe(1)
    expect(sessionChanges.length).toBe(before)
  })

  it('deactivating clears the case and the recording flag, and notifies', () => {
    const { service, sessionChanges } = setup()
    service.activateCase('case-1')
    service.start()
    service.touchExtension()
    service.deactivateCase()

    expect(service.snapshot()).toMatchObject({ activeCaseId: null, sessionActive: false })
    expect(sessionChanges.at(-1)).toEqual({
      sessionActive: false,
      activeCaseId: null,
      captureCount: 0
    })
    // Not `reset()`: the extension is still there, it just has nowhere to
    // record to.
    expect(service.isExtensionConnected()).toBe(true)
  })

  it('reset returns every field to its initial value', () => {
    const { service } = setup()
    service.activateCase('case-1')
    service.start()
    service.countCapture()
    service.touchExtension()
    service.reset()

    expect(service.snapshot()).toEqual({
      activeCaseId: null,
      sessionActive: false,
      captureCount: 0,
      extensionLastSeen: 0,
      startedAt: null
    })
  })

  it('snapshot is a copy, not a live handle on internal state', () => {
    const { service } = setup()
    const snap = service.snapshot()
    service.activateCase('case-1')
    expect(snap.activeCaseId).toBeNull()
  })
})

describe('sessionService — extension heartbeat', () => {
  it('first touch is a rising edge and reports connected', () => {
    const { service, connectionChanges } = setup()
    service.touchExtension()
    expect(connectionChanges).toEqual([true])
    expect(service.isExtensionConnected()).toBe(true)
  })

  it('touches inside the window do not re-notify', () => {
    const { service, connectionChanges, clock } = setup()
    service.touchExtension()
    clock.advance(1_000)
    service.touchExtension()
    clock.advance(1_000)
    service.touchExtension()
    expect(connectionChanges).toEqual([true])
  })

  // The clock advances below are written against a 10 s window, so these pin it
  // rather than tracking the production default (#628 widened it to 90 s).
  it('goes stale once the timeout elapses', () => {
    const { service, clock } = setup({ extensionTimeoutMs: 10_000 })
    service.touchExtension()
    clock.advance(9_999)
    expect(service.isExtensionConnected()).toBe(true)
    clock.advance(2)
    expect(service.isExtensionConnected()).toBe(false)
  })

  it('expiry emits disconnected exactly once', () => {
    const { service, connectionChanges, clock } = setup({ extensionTimeoutMs: 10_000 })
    service.touchExtension()
    clock.advance(10_001)

    service.expireExtensionIfStale()
    service.expireExtensionIfStale()
    service.expireExtensionIfStale()

    expect(connectionChanges).toEqual([true, false])
    expect(service.snapshot().extensionLastSeen).toBe(0)
  })

  it('expiry does nothing when the extension was never seen', () => {
    const { service, connectionChanges } = setup()
    service.expireExtensionIfStale()
    expect(connectionChanges).toEqual([])
  })

  it('isExtensionConnected is false before any touch even when the clock starts at 0', () => {
    // Regression: without the extensionLastSeen > 0 sentinel guard,
    // now() - extensionLastSeen = 0 - 0 = 0 < timeout, incorrectly returning true.
    const service = createSessionService({ now: () => 0, extensionTimeoutMs: 10_000 })
    expect(service.isExtensionConnected()).toBe(false)
  })

  it('touchExtension fires a rising edge even when the clock starts at 0', () => {
    // Regression: without the sentinel guard, wasConnected would be true at
    // time 0 (because 0 - 0 = 0 < timeout), suppressing the rising-edge event.
    const connectionChanges: boolean[] = []
    const service = createSessionService({
      now: () => 0,
      extensionTimeoutMs: 10_000,
      emitExtensionConnection: (c) => connectionChanges.push(c)
    })
    service.touchExtension()
    expect(connectionChanges).toEqual([true])
  })

  // #631: the version rides the connection event, so the app can flag an extension that Chrome
  // has not reloaded since the app updated.
  describe('reported version', () => {
    function versionSetup() {
      const events: [boolean, string | null][] = []
      const clock = makeClock()
      const service = createSessionService({
        emitExtensionConnection: (connected, version) => events.push([connected, version]),
        now: clock.now,
        extensionTimeoutMs: 10_000
      })
      return { service, events, clock }
    }

    it('the rising edge carries the version the extension reported', () => {
      const { service, events } = versionSetup()
      service.touchExtension('1.0.1-beta.20')
      expect(events).toEqual([[true, '1.0.1-beta.20']])
    })

    it('a touch with no version reports none', () => {
      const { service, events } = versionSetup()
      service.touchExtension()
      expect(events).toEqual([[true, null]])
    })

    it('the same version inside the window does not re-notify', () => {
      const { service, events, clock } = versionSetup()
      service.touchExtension('1.0.1')
      clock.advance(1_000)
      service.touchExtension('1.0.1')
      expect(events).toEqual([[true, '1.0.1']])
    })

    it('a new version inside the window notifies without a falling edge', () => {
      const { service, events, clock } = versionSetup()
      service.touchExtension()
      clock.advance(1_000)
      service.touchExtension('1.0.2')
      clock.advance(1_000)
      service.touchExtension('1.0.2')
      expect(events).toEqual([
        [true, null],
        [true, '1.0.2']
      ])
    })

    it('expiry reports no version, and the next touch is a rising edge with its own', () => {
      const { service, events, clock } = versionSetup()
      service.touchExtension('1.0.1')
      clock.advance(10_001)
      service.expireExtensionIfStale()
      service.touchExtension('1.0.1')
      expect(events).toEqual([
        [true, '1.0.1'],
        [false, null],
        [true, '1.0.1']
      ])
    })
  })

  it('a touch after expiry is a fresh rising edge', () => {
    const { service, connectionChanges, clock } = setup({ extensionTimeoutMs: 10_000 })
    service.touchExtension()
    clock.advance(10_001)
    service.expireExtensionIfStale()
    service.touchExtension()
    expect(connectionChanges).toEqual([true, false, true])
  })

  it('honours an injected timeout', () => {
    const { service, clock } = setup({ extensionTimeoutMs: 50 })
    service.touchExtension()
    clock.advance(51)
    expect(service.isExtensionConnected()).toBe(false)
  })

  // The tests below run on the production defaults on purpose: the bug in #628
  // was that the window was shorter than the extension's 30 s poll, so a healthy
  // extension flapped. They pin DEFAULT_EXTENSION_TIMEOUT_MS only; the poll
  // constant is read solely by startHeartbeatMonitor and is pinned there.
  it('the default window is exactly 90 s', () => {
    const { service, clock } = setup()
    service.touchExtension()
    clock.advance(89_999)
    expect(service.isExtensionConnected()).toBe(true)
    clock.advance(1)
    expect(service.isExtensionConnected()).toBe(false)
  })

  it('the default window survives 60 s idle and then expires once by 90 s', () => {
    const { service, connectionChanges, clock } = setup()
    service.touchExtension()

    // Hand-driven expiry checks in 15 s steps, standing in for the monitor.
    for (let elapsed = 15_000; elapsed <= 60_000; elapsed += 15_000) {
      clock.advance(15_000)
      service.expireExtensionIfStale()
      expect(service.isExtensionConnected()).toBe(true)
    }
    expect(connectionChanges).toEqual([true])

    for (let elapsed = 75_000; elapsed <= 90_000; elapsed += 15_000) {
      clock.advance(15_000)
      service.expireExtensionIfStale()
    }
    expect(service.isExtensionConnected()).toBe(false)
    expect(connectionChanges).toEqual([true, false])

    clock.advance(15_000)
    service.expireExtensionIfStale()
    expect(connectionChanges).toEqual([true, false])
  })

  it('the real 30 s poll cadence stays connected through two minutes', () => {
    const { service, connectionChanges, clock } = setup()
    service.touchExtension()

    for (let elapsed = 15_000; elapsed <= 120_000; elapsed += 15_000) {
      clock.advance(15_000)
      if (elapsed % 30_000 === 0) service.touchExtension()
      service.expireExtensionIfStale()
      expect(service.isExtensionConnected()).toBe(true)
    }

    expect(connectionChanges).toEqual([true])
  })
})

describe('sessionService — heartbeat monitor', () => {
  it('polls for expiry on the configured interval', () => {
    vi.useFakeTimers()
    try {
      const { service, connectionChanges, clock } = setup({
        heartbeatPollMs: 100,
        extensionTimeoutMs: 10_000
      })
      service.touchExtension()
      service.startHeartbeatMonitor()

      clock.advance(10_001)
      vi.advanceTimersByTime(100)

      expect(connectionChanges).toEqual([true, false])
      service.stopHeartbeatMonitor()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stopping the monitor halts polling', () => {
    vi.useFakeTimers()
    try {
      const { service, connectionChanges, clock } = setup({
        heartbeatPollMs: 100,
        extensionTimeoutMs: 10_000
      })
      service.touchExtension()
      service.startHeartbeatMonitor()
      service.stopHeartbeatMonitor()

      clock.advance(10_001)
      vi.advanceTimersByTime(1_000)

      expect(connectionChanges).toEqual([true])
    } finally {
      vi.useRealTimers()
    }
  })

  it('starting twice does not stack intervals', () => {
    vi.useFakeTimers()
    try {
      const { service, connectionChanges, clock } = setup({
        heartbeatPollMs: 100,
        extensionTimeoutMs: 10_000
      })
      service.touchExtension()
      service.startHeartbeatMonitor()
      service.startHeartbeatMonitor()

      clock.advance(10_001)
      vi.advanceTimersByTime(100)

      // Two stacked intervals would emit `false` twice on the same tick.
      expect(connectionChanges).toEqual([true, false])
      service.stopHeartbeatMonitor()
    } finally {
      vi.useRealTimers()
    }
  })

  // Pins DEFAULT_HEARTBEAT_POLL_MS. The tests above inject `heartbeatPollMs`, and
  // startHeartbeatMonitor is its only reader, so without this a drift in the
  // default — which sets worst-case disconnect detection — goes unnoticed.
  it('the default poll interval ticks at 15 s and not before', () => {
    vi.useFakeTimers()
    try {
      const { service, connectionChanges, clock } = setup()
      service.touchExtension()
      service.startHeartbeatMonitor()

      clock.advance(90_000)
      vi.advanceTimersByTime(14_999)
      expect(connectionChanges).toEqual([true])

      vi.advanceTimersByTime(1)
      expect(connectionChanges).toEqual([true, false])
      service.stopHeartbeatMonitor()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('sessionService — notification is optional', () => {
  it('works with no callbacks injected', () => {
    const service = createSessionService()
    expect(() => {
      service.activateCase('case-1')
      service.start()
      service.touchExtension()
      service.stop()
      service.deactivateCase()
    }).not.toThrow()
  })
})

describe('sessionService — the end of a Capture Session (#1831)', () => {
  function withEndHook() {
    const order: string[] = []
    const onSessionEnded = vi.fn(() => order.push('ended'))
    const harness = setup({
      emitSessionChange: (s) => order.push(`change:${s.sessionActive}`),
      onSessionEnded
    })
    return { ...harness, onSessionEnded, order }
  }

  it('stop fires onSessionEnded once, after the change it notifies', () => {
    const { service, onSessionEnded, order } = withEndHook()
    service.activateCase('case-1')
    service.start()
    service.stop()
    expect(onSessionEnded).toHaveBeenCalledTimes(1)
    expect(order.slice(-2)).toEqual(['change:false', 'ended'])
    service.stop()
    expect(onSessionEnded).toHaveBeenCalledTimes(1)
  })

  it('deactivating the Case of a running Capture Session fires it', () => {
    const { service, onSessionEnded } = withEndHook()
    service.activateCase('case-1')
    service.start()
    service.deactivateCase()
    expect(onSessionEnded).toHaveBeenCalledTimes(1)
  })

  it('does not fire when nothing was running, nor on start or reset', () => {
    const { service, onSessionEnded } = withEndHook()
    service.activateCase('case-1')
    service.stop()
    service.deactivateCase()
    service.activateCase('case-1')
    service.start()
    service.start()
    service.reset()
    expect(onSessionEnded).not.toHaveBeenCalled()
  })
})

describe('sessionService — a pinned Active Case (#1831)', () => {
  it('leaves another Case inactive while pinned, and notifies nothing', () => {
    const { service, sessionChanges } = setup()
    service.activateCase('case-1')
    service.start()
    service.pinActiveCase()
    const before = sessionChanges.length
    expect(service.activateCase('case-2')).toBe(false)
    expect(service.snapshot()).toMatchObject({ activeCaseId: 'case-1', sessionActive: true })
    expect(sessionChanges.length).toBe(before)
  })

  it('still answers an activation of the pinned Case as before', () => {
    const { service, sessionChanges } = setup()
    service.activateCase('case-1')
    service.pinActiveCase()
    expect(service.activateCase('case-1')).toBe(true)
    expect(sessionChanges).toHaveLength(2)
    expect(service.snapshot().activeCaseId).toBe('case-1')
  })

  it('lets another Case become active once unpinned', () => {
    const { service } = setup()
    service.activateCase('case-1')
    service.pinActiveCase()
    service.unpinActiveCase()
    expect(service.activateCase('case-2')).toBe(true)
    expect(service.snapshot().activeCaseId).toBe('case-2')
  })

  it('lifts when the Capture Session stops, and not on a stop with none running', () => {
    const { service } = setup()
    service.activateCase('case-1')
    service.pinActiveCase()
    service.stop()
    service.activateCase('case-2')
    expect(service.snapshot().activeCaseId).toBe('case-1')
    service.start()
    service.stop()
    service.activateCase('case-2')
    expect(service.snapshot().activeCaseId).toBe('case-2')
  })

  it('lifts when its Case is deactivated', () => {
    const { service } = setup()
    service.activateCase('case-1')
    service.pinActiveCase()
    service.deactivateCase()
    service.activateCase('case-2')
    expect(service.snapshot().activeCaseId).toBe('case-2')
  })

  it('lifts on reset', () => {
    const { service } = setup()
    service.activateCase('case-1')
    service.pinActiveCase()
    service.reset()
    service.activateCase('case-2')
    expect(service.snapshot().activeCaseId).toBe('case-2')
  })
})

describe('sessionService — when a Capture Session started (#1831)', () => {
  it('records the start, keeps it while the Capture Session runs, and clears it on stop', () => {
    const { service, clock } = setup()
    service.activateCase('case-1')
    expect(service.snapshot().startedAt).toBeNull()
    service.start()
    const started = clock.now()
    clock.advance(42_000)
    service.countCapture()
    service.activateCase('case-1')
    expect(service.snapshot().startedAt).toBe(started)
    service.stop()
    expect(service.snapshot().startedAt).toBeNull()
  })

  it('restarts the clock when start is called again, as it zeroes the capture count', () => {
    const { service, clock } = setup()
    service.activateCase('case-1')
    service.start()
    clock.advance(5_000)
    service.start()
    expect(service.snapshot().startedAt).toBe(clock.now())
  })

  it('clears it when the Case is deactivated, and on reset', () => {
    const { service } = setup()
    service.activateCase('case-1')
    service.start()
    service.deactivateCase()
    expect(service.snapshot().startedAt).toBeNull()
    service.activateCase('case-1')
    service.start()
    service.reset()
    expect(service.snapshot().startedAt).toBeNull()
  })
})
