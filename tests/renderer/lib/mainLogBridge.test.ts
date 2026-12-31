import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBridge } from '../fakeBridge'

const toastFns = { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn() }
vi.mock('sonner', () => ({ toast: toastFns }))

let listener: ((e: unknown) => void) | null = null

beforeEach(() => {
  vi.clearAllMocks()
  listener = null
  fakeBridge({
    onLogEntry: (cb: (e: unknown) => void) => {
      listener = cb
      return () => {}
    },
    diagnostics: { log: vi.fn() }
  })
})

function entry(level: string) {
  return {
    id: 'a1',
    sessionId: 's1',
    timestamp: '',
    level,
    source: 'captureServer',
    code: 'capture.failed'
  }
}

describe('mainLogBridge', () => {
  it('toasts main-process errors', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.(entry('error'))
    expect(toastFns.error).toHaveBeenCalled()
  })

  it('does not re-log a main entry back to main', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.(entry('error'))
    // The entry is already on disk — logging it again would loop.
    expect(window.birdbrain.diagnostics.log).not.toHaveBeenCalled()
  })

  it('ignores info entries', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.(entry('info'))
    expect(toastFns.info).not.toHaveBeenCalled()
  })

  it('does not toast a failed request, which the renderer surfaces itself', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({ ...entry('error'), source: 'ipc', code: 'ipc.request_threw' })
    listener?.({ ...entry('warn'), id: 'a2', source: 'ipc', code: 'ipc.request_refused' })
    expect(toastFns.error).not.toHaveBeenCalled()
    expect(toastFns.warning).not.toHaveBeenCalled()
  })

  it('does not toast an imported row the startup repair could not fix', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({ ...entry('warn'), source: 'exhibits', code: 'exhibits.path_unrepaired' })
    listener?.({ ...entry('warn'), id: 'a2', source: 'staging', code: 'staging.path_unrepaired' })
    expect(toastFns.warning).not.toHaveBeenCalled()
  })

  it('does not toast a window that stopped responding, which leaves nothing to do', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    for (const [i, code] of [
      'app.window_unresponsive',
      'app.window_call_stack',
      'app.window_responsive'
    ].entries()) {
      listener?.({ ...entry('warn'), id: `h${i}`, source: 'app', code })
    }
    expect(toastFns.warning).not.toHaveBeenCalled()
  })

  it('does not toast a failed Staging Pool upload, which the mutation already shows', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({ ...entry('error'), source: 'staging', code: 'staging.upload_failed' })
    expect(toastFns.error).not.toHaveBeenCalled()
  })

  it('does not toast a file not checked for a tool report, which the commit already says', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({ ...entry('warn'), source: 'exhibits', code: 'exhibits.report_unchecked' })
    expect(toastFns.warning).not.toHaveBeenCalled()
  })

  it('does not toast an exhibit id the startup backfill could not confirm', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({ ...entry('warn'), source: 'exhibits', code: 'exhibits.renumber_unconfirmed_id' })
    listener?.({
      ...entry('warn'),
      id: 'a2',
      source: 'exhibits',
      code: 'exhibits.thumbnail_unconfirmed_id'
    })
    expect(toastFns.warning).not.toHaveBeenCalled()
  })

  it('does not toast a failed background job, which the capture activity already shows', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({
      ...entry('warn'),
      source: 'backgroundRenderer',
      code: 'backgroundRenderer.job_failed'
    })
    expect(toastFns.warning).not.toHaveBeenCalled()
  })

  it("does not toast a background job's unrecorded progress, since the job goes on", async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({
      ...entry('warn'),
      source: 'backgroundRenderer',
      code: 'backgroundRenderer.job_phase_failed'
    })
    expect(toastFns.warning).not.toHaveBeenCalled()
  })

  // With two workers the code is logged when one slot stops and the other still captures, so
  // the notice says what failed, not that captures stopped.
  it('toasts a stopped queue slot with wording that holds while a capture still runs', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({
      ...entry('error'),
      source: 'backgroundRenderer',
      code: 'backgroundRenderer.job_queue_failed'
    })
    expect(toastFns.error).toHaveBeenCalledWith(
      "Couldn't read or update the background capture queue",
      expect.objectContaining({ id: 'm:backgroundRenderer:backgroundRenderer.job_queue_failed' })
    )
  })

  // The start dialog's card says it, and the Personas section says it for a cookie import.
  it('does not toast a failed launch, live or replayed', async () => {
    const failed = { ...entry('warn'), source: 'launchedBrowser' }
    const recentEntries = vi.fn().mockResolvedValue([
      // Newest first. The older entry does toast, so the replay is seen to have run.
      { ...failed, id: 'r2', code: 'launchedBrowser.launch_failed' },
      { ...failed, id: 'r1', code: 'launchedBrowser.leftover_running' }
    ])
    fakeBridge({
      onLogEntry: (cb: (e: unknown) => void) => {
        listener = cb
        return () => {}
      },
      diagnostics: { log: vi.fn(), recentEntries }
    })
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({ ...failed, code: 'launchedBrowser.launch_failed' })
    await vi.waitFor(() => expect(toastFns.warning).toHaveBeenCalled())
    expect(toastFns.warning).toHaveBeenCalledExactlyOnceWith(
      'A launched browser from an earlier run may still be open',
      expect.anything()
    )
  })

  it('ignores renderer-originated entries so they do not toast twice', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    // notify.error already toasted this one before sending it to main; main
    // wrote it and echoed it straight back out.
    listener?.({ ...entry('error'), source: 'renderer' })
    expect(toastFns.error).not.toHaveBeenCalled()
  })

  it('collapses a retry storm onto one toast while citing the newest entry', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    listener?.({ ...entry('error'), id: 'aaa' })
    listener?.({ ...entry('error'), id: 'bbb' })
    listener?.({ ...entry('error'), id: 'ccc' })

    const ids = toastFns.error.mock.calls.map((c) => c[1].id)
    expect(new Set(ids).size).toBe(1)

    const dispatched = vi.fn()
    window.addEventListener('birdbrain:report', dispatched)
    toastFns.error.mock.calls.at(-1)![1].action.onClick()
    expect(dispatched.mock.calls[0][0].detail).toEqual({ correlationId: 'ccc' })
  })

  // Regression guard: recentEntries reads the tail of the log FILE, which spans
  // launches. Without a session filter the tester is greeted on every start by
  // toasts for failures from a previous run, whose "Report this" cites a
  // correlation id from a session the current bundle may not contain.
  it('replays only the current session, not failures from previous launches', async () => {
    const previous = { ...entry('error'), id: 'old', sessionId: 's0', code: 'capture.failed' }
    const current = { ...entry('error'), id: 'new', sessionId: 's1', code: 'ipc.handler_threw' }
    fakeBridge({
      onLogEntry: (cb: (e: unknown) => void) => {
        listener = cb
        return () => {}
      },
      diagnostics: {
        log: vi.fn(),
        // Newest first, matching readRecentEntries.
        recentEntries: vi.fn().mockResolvedValue([current, previous])
      }
    })

    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()
    await vi.waitFor(() => expect(toastFns.error).toHaveBeenCalled())

    expect(toastFns.error).toHaveBeenCalledTimes(1)
  })

  // The dedupe set is bounded, so a long-lived renderer under a retry loop does
  // not accumulate ids forever. Eviction is FIFO, so recent ids — the ones that
  // actually matter for replay/live overlap — stay covered.
  it('keeps deduplicating recent entries after far more than the bound', async () => {
    const { subscribeToMainLog } = await import('@renderer/lib/mainLogBridge')
    subscribeToMainLog()

    for (let i = 0; i < 500; i++) {
      listener?.({ ...entry('error'), id: `e${i}`, code: 'capture.failed' })
    }
    const afterFlood = toastFns.error.mock.calls.length

    // A just-seen id must still be recognised as a duplicate.
    listener?.({ ...entry('error'), id: 'e499', code: 'capture.failed' })
    expect(toastFns.error.mock.calls.length).toBe(afterFlood)
  })
})
