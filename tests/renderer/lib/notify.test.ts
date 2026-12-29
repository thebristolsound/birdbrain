import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBridge } from '../fakeBridge'
import { LOG_CODES } from '@shared/types'

const toastFns = {
  error: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  info: vi.fn()
}
vi.mock('sonner', () => ({ toast: toastFns }))

const log = vi.fn().mockResolvedValue('cid-1')

beforeEach(() => {
  vi.clearAllMocks()
  fakeBridge({ diagnostics: { log } })
})

describe('notify', () => {
  it('raises a toast and writes a durable log entry for an error', async () => {
    const { notify } = await import('@renderer/lib/notify')
    notify.error('Could not save note', { code: 'mutation.failed' })

    expect(toastFns.error).toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', code: 'mutation.failed' })
    )
  })

  it('never sends the toast text or the error message to the durable log', async () => {
    const { notify } = await import('@renderer/lib/notify')
    notify.error('Could not save note in Operation Blackbird', {
      code: 'mutation.failed',
      cause: new Error('ENOENT: no such file, open /home/tester/Operation Blackbird/x.mhtml')
    })

    const payload = JSON.stringify(log.mock.calls[0][0])
    expect(payload).not.toContain('Blackbird')
    expect(payload).not.toContain('tester')
    expect(payload).toContain('"error":"Error"')
  })

  it('does not write success toasts to the durable log', async () => {
    const { notify } = await import('@renderer/lib/notify')
    notify.success('Case exported')

    expect(toastFns.success).toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })

  it('passes a success subtitle and action through to the toast', async () => {
    const { notify } = await import('@renderer/lib/notify')
    const onClick = vi.fn()
    notify.success('Case Archive saved', {
      description: '/tmp/case.bbcase',
      action: { label: 'Show in folder', onClick }
    })

    expect(toastFns.success).toHaveBeenCalledWith(
      'Case Archive saved',
      expect.objectContaining({
        description: '/tmp/case.bbcase',
        action: { label: 'Show in folder', onClick }
      })
    )
  })

  it('keys a success toast on its subtitle as well as its title', async () => {
    const { notify } = await import('@renderer/lib/notify')
    notify.success('Export written', { description: 'Working Copy · /tmp/a.zip' })
    notify.success('Export written', { description: 'Working Copy · /tmp/b.zip' })
    notify.success('Export written', { description: 'Working Copy · /tmp/b.zip' })

    const [a, b, bAgain] = toastFns.success.mock.calls.map((c) => c[1]?.id)
    expect(a).not.toBe(b)
    expect(bAgain).toBe(b)
  })

  it.each(['success', 'info'] as const)(
    'gives %s a wrapped subtitle and an action, and keeps two of the same words apart by key',
    async (kind) => {
      const { notify } = await import('@renderer/lib/notify')
      const action = { label: 'Undo', onClick: vi.fn() }
      for (const key of ['note-1', 'note-2', 'note-2']) {
        notify[kind]('Removed evidence', { description: 'A sentence.', wrap: true, action, key })
      }

      expect(toastFns[kind]).toHaveBeenCalledWith(
        'Removed evidence',
        expect.objectContaining({
          description: 'A sentence.',
          action,
          classNames: { description: 'whitespace-normal!' }
        })
      )
      const [a, b, bAgain] = toastFns[kind].mock.calls.map((c) => c[1]?.id)
      expect(a).not.toBe(b)
      expect(bAgain).toBe(b)
    }
  )

  it('keeps the subtitle of an error through the render that adds Report this', async () => {
    const { notify } = await import('@renderer/lib/notify')
    notify.error('evidence was not removed', { description: 'Try again.', code: 'mutation.failed' })
    await vi.waitFor(() => expect(toastFns.error).toHaveBeenCalledTimes(2))

    for (const [, config] of toastFns.error.mock.calls) {
      expect(config.description).toBe('Try again.')
    }
    expect(JSON.stringify(log.mock.calls[0][0])).not.toContain('Try again.')
  })

  it('collapses a storm of identical errors onto one toast id', async () => {
    const { notify } = await import('@renderer/lib/notify')
    notify.error('Capture failed', { code: 'capture.failed' })
    notify.error('Capture failed', { code: 'capture.failed' })
    notify.error('Capture failed', { code: 'capture.failed' })

    const ids = toastFns.error.mock.calls.map((c) => c[1]?.id)
    expect(new Set(ids).size).toBe(1)
  })

  it('re-renders the toast with the correlation id once the log resolves', async () => {
    const { notify } = await import('@renderer/lib/notify')
    notify.error('Capture failed', { code: 'capture.failed' })
    await vi.waitFor(() => expect(toastFns.error).toHaveBeenCalledTimes(2))

    const [first, second] = toastFns.error.mock.calls
    expect(second[1].id).toBe(first[1].id)

    // Report this must cite the entry the tester is actually looking at.
    const dispatched = vi.fn()
    window.addEventListener('birdbrain:report', dispatched)
    second[1].action.onClick()
    expect(dispatched.mock.calls[0][0].detail).toEqual({ correlationId: 'cid-1' })
  })
})

describe('labelForCode', () => {
  // The Log tab shows the label and not the code, so two codes sharing one read as one.
  it('gives every log code its own label', async () => {
    const { labelForCode } = await import('@renderer/lib/notify')
    const labels = LOG_CODES.map((code) => labelForCode(code))
    const repeated = labels.filter((label, i) => labels.indexOf(label) !== i)
    expect(repeated).toEqual([])
  })

  // settings.ts logs this code again after the operator chooses an Egress (pinned in
  // tests/main/services/settings.test.ts), so the label cannot say none is chosen yet.
  it('states the unreadable-settings Egress clause as a condition, not a current state', async () => {
    const { labelForCode } = await import('@renderer/lib/notify')
    const label = labelForCode('settings.unreadable_timestamping_fail_closed')
    expect(label).not.toMatch(/until an Egress is chosen/)
    expect(label).toMatch(/unless an Egress is chosen/)
  })

  // The label is built from the shared constant, so its text is not in the source.
  it('says what waits for an Operator name in the words the refusals use', async () => {
    const { labelForCode } = await import('@renderer/lib/notify')
    expect(labelForCode('exhibits.backfill_deferred')).toBe(
      'Exhibit migration waits for an Operator name. Set one in Settings → Operator.'
    )
  })

  // The endpoint check compares the address and the port and cannot tell why one differs, so the
  // label gives no reason.
  it('says what the Egress check found when it ends a Capture Session', async () => {
    const { labelForCode } = await import('@renderer/lib/notify')
    expect(labelForCode('launchedBrowser.egress_bypass')).toBe(
      'Ended the Capture Session: a response in the launched browser did not come from an ' +
        'address and port Birdbrain found for the Egress proxy'
    )
  })

  // The notice shows beside a restore result that can offer Undo restore, so it gives no next
  // step of its own (#2431).
  it('says only that the database did not reopen', async () => {
    const { labelForCode } = await import('@renderer/lib/notify')
    expect(labelForCode('db.reopen_failed')).toBe("Couldn't reopen the database.")
  })

  // A process that ended and one that is alive and stuck read differently in the Log tab (#2727).
  it('labels a renderer crash apart from a window that stopped responding', async () => {
    const { labelForCode } = await import('@renderer/lib/notify')
    expect(labelForCode('app.render_process_gone')).toBe('A page process stopped')
    expect(labelForCode('app.window_unresponsive')).toBe(
      'The window, or a page shown in it, stopped responding'
    )
    expect(labelForCode('app.window_call_stack')).toBe(
      'Recorded the code the window was running when it stopped responding'
    )
    expect(labelForCode('app.window_responsive')).toBe(
      'The window, or a page shown in it, is responding again'
    )
  })
})
