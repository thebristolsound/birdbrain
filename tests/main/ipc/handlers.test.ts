import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import type { IpcHandlers } from '@main/ipc/handlers'

const registered = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>()

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
      registered.set(channel, fn)
    }
  }
}))

const { IpcFailure } = await import('@main/ipcWrap')
const { registerHandlers } = await import('@main/ipc/handlers')

const sent: unknown[][] = []
const event = {
  sender: { send: (...args: unknown[]) => sent.push(args) }
} as unknown as IpcMainInvokeEvent

describe('registerHandlers', () => {
  beforeEach(() => {
    registered.clear()
    sent.length = 0
  })

  it('registers each handler of the table under its channel', () => {
    registerHandlers({
      'app:getVersion': () => '1.2.3',
      'shell:openPath': async () => {}
    })
    expect([...registered.keys()].sort()).toEqual(['app:getVersion', 'shell:openPath'])
  })

  it("passes the call's arguments on and wraps the result in the envelope", async () => {
    const openPath = vi.fn<(path: string) => Promise<void>>(async () => {})
    const table: IpcHandlers<'shell:openPath' | 'app:getVersion'> = {
      'shell:openPath': (_, path) => openPath(path),
      'app:getVersion': () => '1.2.3'
    }
    registerHandlers(table)

    await expect(registered.get('shell:openPath')?.(event, '/tmp/report.html')).resolves.toEqual({
      ok: true,
      data: undefined
    })
    expect(openPath).toHaveBeenCalledWith('/tmp/report.html')
    await expect(registered.get('app:getVersion')?.(event)).resolves.toEqual({
      ok: true,
      data: '1.2.3'
    })
  })

  it('turns a refusal into the refusal envelope', async () => {
    registerHandlers({
      'shell:openPath': () => {
        throw new IpcFailure('Path not permitted', 'FORBIDDEN_PATH')
      }
    })
    await expect(registered.get('shell:openPath')?.(event, '/etc/passwd')).resolves.toEqual({
      ok: false,
      error: 'Path not permitted',
      code: 'FORBIDDEN_PATH'
    })
  })

  it('gives a handler a caller that sends to the window that made the call', async () => {
    registerHandlers({
      'export:generate': (caller, caseId) => {
        caller.send('event:exportProgress', { caseId, step: 'Hashing', percent: 40 })
        return { canceled: true }
      }
    })
    await registered.get('export:generate')?.(event, 'case-1', { format: 'zip' })
    expect(sent).toEqual([
      ['event:exportProgress', { caseId: 'case-1', step: 'Hashing', percent: 40 }]
    ])
  })

  it('drops sends to a destroyed window and fires onLeave on close, crash or main-frame navigation', async () => {
    let destroyed = false
    const emitter = new EventEmitter()
    const send = vi.fn()
    const senderEvent = {
      sender: Object.assign(emitter, { send, isDestroyed: () => destroyed })
    } as unknown as IpcMainInvokeEvent

    const left = vi.fn()
    let unwatch: (() => void) | undefined
    registerHandlers({
      'app:getVersion': (caller) => {
        unwatch = caller.onLeave?.(left)
        caller.send('event:exportProgress', { caseId: 'c1', step: 'before', percent: 10 })
        destroyed = true
        caller.send('event:exportProgress', { caseId: 'c1', step: 'after', percent: 20 })
        return '1.0.0'
      }
    })

    await registered.get('app:getVersion')?.(senderEvent)
    expect(send).toHaveBeenCalledTimes(1)

    // Same-document and subframe navigations must not fire onLeave.
    emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    emitter.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect(left).not.toHaveBeenCalled()

    emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    emitter.emit('render-process-gone', {}, { reason: 'crashed' })
    emitter.emit('destroyed')
    expect(left).toHaveBeenCalledTimes(3)

    unwatch?.()
    for (const name of ['destroyed', 'render-process-gone', 'did-start-navigation']) {
      expect(emitter.listenerCount(name)).toBe(0)
    }
  })
})
