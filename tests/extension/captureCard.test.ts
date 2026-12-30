// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { removeToast, showToast, updateToast } from '@extension/toast'
import { suppressCaptureUi, releaseCaptureUiSuppression } from '@extension/captureSuppression'
import type { StoredScreenshot } from '@extension/toast'
import type { CaptureCardDetails } from '@shared/schemas'

const card: CaptureCardDetails = {
  caseId: 'case-1',
  captureId: 'capture-1',
  caseName: 'Nightjar',
  title: '<img src=x onerror=alert(1)>',
  format: 'mhtml',
  hash: 'a'.repeat(64),
  manifestIndex: 42,
  tags: [
    { id: 't-1', name: 'Evidence', color: '#f59e0b', applied: false },
    { id: 't-2', name: 'Review', color: '#ec4899', applied: true },
    { id: 't-3', name: 'Lead', color: '#0ea5e9', applied: false }
  ]
}
const send = vi.fn()
const shadow = () => document.getElementById('birdbrain-capture-toast')!.shadowRoot!
let clickListeners: WeakMap<EventTarget, EventListener>
// Unit-level browser input: jsdom cannot create trusted DOM events. The browser
// harness separately proves real pointer input passes and page script cannot.
const click = (selector: string): void => {
  const button = shadow().querySelector<HTMLButtonElement>(selector)!
  clickListeners.get(button)!.call(button, { isTrusted: true } as MouseEvent)
}
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  clickListeners = new WeakMap()
  const addListener = EventTarget.prototype.addEventListener
  vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function (
    this: EventTarget,
    type,
    listener,
    options
  ) {
    if (type === 'click' && typeof listener === 'function') clickListeners.set(this, listener)
    return addListener.call(this, type, listener, options)
  })
  releaseCaptureUiSuppression()
  document.body.innerHTML = '<main><p>Original evidence</p></main>'
  send.mockReset().mockResolvedValue({ ok: true })
  vi.stubGlobal('chrome', { runtime: { sendMessage: send } })
})
afterEach(() => {
  suppressCaptureUi()
  releaseCaptureUiSuppression()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('post-capture card', () => {
  it('rejects page-script clicks on every privileged card action', async () => {
    updateToast({ status: 'success', card })
    for (const selector of ['.tag', '.view', '.recapture']) {
      shadow().querySelector<HTMLButtonElement>(selector)!.click()
    }
    await settle()
    expect(send).not.toHaveBeenCalled()
    expect(shadow().querySelector('.tag')!.getAttribute('aria-pressed')).toBe('false')
    expect(shadow().querySelector('.card')).not.toBeNull()
  })

  it('renders saved facts as inert text, three real tag toggles, and full-page mode', async () => {
    updateToast({ status: 'success', card })
    expect(shadow().textContent).toContain('Captured to Nightjar')
    expect(shadow().querySelector('.title')!.textContent).toBe(card.title)
    expect(shadow().querySelector('img')).toBeNull()
    expect(shadow().querySelector('.facts')!.textContent).toBe(
      'Full page · MHTML · sha256 recorded · #42'
    )
    expect(shadow().querySelector('.facts')!.getAttribute('title')).toBe(`SHA-256: ${card.hash}`)
    expect(shadow().querySelectorAll('.tag')).toHaveLength(3)
    click('.tag')
    await settle()
    expect(send).toHaveBeenCalledWith({
      type: 'CAPTURE_CARD_ACTION',
      captureId: card.captureId,
      action: 'tag',
      tagId: 't-1',
      applied: true
    })
    expect(shadow().querySelector('.tag')!.getAttribute('aria-pressed')).toBe('true')
    click('.tag')
    await settle()
    expect(shadow().querySelector('.tag')!.getAttribute('aria-pressed')).toBe('false')
  })

  it('keeps a failed toggle unchanged and surfaces its error', async () => {
    updateToast({ status: 'degraded', card, scrolling: true, message: 'Screenshot too large' })
    send.mockResolvedValueOnce({ ok: false, error: 'Could not update tag' })
    click('.tag')
    await settle()
    expect(shadow().querySelector('.tag')!.getAttribute('aria-pressed')).toBe('false')
    expect(shadow().querySelector('[role=alert]')!.textContent).toBe('Could not update tag')
    expect(shadow().querySelector('.facts')!.textContent).toContain('Full page (scrolling)')
    expect(shadow().querySelector('.warning')!.textContent).toBe('Screenshot too large')
  })

  it('marks a degraded fallback with the amber marker and names the stored screenshot', () => {
    updateToast({
      status: 'degraded',
      card,
      scrolling: true,
      message: 'Captured (full-page screenshot failed; visible part of the page only)',
      storedScreenshot: 'viewport'
    })
    expect(shadow().querySelector('.check')).toBeNull()
    expect(shadow().querySelector('.warn')).not.toBeNull()
    expect(shadow().querySelector('.facts')!.textContent).toBe(
      'Visible-area screenshot only · MHTML · sha256 recorded · #42'
    )
    expect(shadow().querySelector('.facts')!.getAttribute('title')).toBe(`SHA-256: ${card.hash}`)
  })

  it.each([
    { request: 'full-page', scrolling: false, lead: '' },
    { request: 'scrolling', scrolling: true, lead: '' },
    {
      request: 'scrolling, fallen back to full-page',
      scrolling: true,
      lead: 'scrolling screenshot failed; '
    }
  ])('calls a cut-short screenshot partial ($request)', ({ scrolling, lead }) => {
    const note = `Captured (${lead}partial screenshot: cut at the size limit, 20,000 pixels down a 30,000-pixel page)`
    updateToast({
      status: 'degraded',
      card,
      scrolling,
      message: note,
      storedScreenshot: 'partial'
    })
    expect(shadow().querySelector('.check')).toBeNull()
    expect(shadow().querySelector('.warn')).not.toBeNull()
    expect(shadow().querySelector('.facts')!.textContent).toBe(
      'Partial screenshot · MHTML · sha256 recorded · #42'
    )
    expect(shadow().querySelector('.warning')!.textContent).toBe(note)
    const text = shadow().querySelector('.card')!.textContent!
    expect(text).not.toMatch(/Full page|Scrolling screenshot/)
  })

  it('names a complete, a cut-short and a visible-area screenshot differently', () => {
    const facts = (options: Parameters<typeof updateToast>[0]): string => {
      updateToast(options)
      return shadow().querySelector('.facts')!.textContent!.split(' · MHTML')[0]
    }
    expect([
      facts({ status: 'success', card, storedScreenshot: 'full-page' }),
      facts({ status: 'degraded', card, storedScreenshot: 'partial' }),
      facts({ status: 'degraded', card, storedScreenshot: 'viewport' })
    ]).toEqual(['Full page', 'Partial screenshot', 'Visible-area screenshot only'])
  })

  it('marks a capture stored without its screenshot as degraded, naming no screenshot', () => {
    updateToast({
      status: 'degraded',
      card,
      scrolling: true,
      message: 'Captured (screenshot too large)',
      storedScreenshot: 'none'
    })
    expect(shadow().querySelector('.check')).toBeNull()
    expect(shadow().querySelector('.warn')).not.toBeNull()
    expect(shadow().querySelector('.facts')!.textContent).toBe(
      'No screenshot stored · MHTML · sha256 recorded · #42'
    )
  })

  it.each<StoredScreenshot>(['scrolling', 'full-page', 'partial', 'viewport', 'none'])(
    'names the stored %s kind as a screenshot on a degraded card',
    (storedScreenshot) => {
      updateToast({ status: 'degraded', card, scrolling: true, storedScreenshot })
      const label = shadow().querySelector('.facts')!.textContent!.split(' · MHTML')[0]
      expect(label).toMatch(/\bscreenshot\b/)
      if (storedScreenshot === 'none') expect(label).not.toContain('taken')
    }
  )

  it('names a stored scrolling screenshot on a degraded card', () => {
    updateToast({ status: 'degraded', card, scrolling: true, storedScreenshot: 'scrolling' })
    expect(shadow().querySelector('.facts')!.textContent).toBe(
      'Scrolling screenshot · MHTML · sha256 recorded · #42'
    )
  })

  it('names a stored full-page screenshot on a degraded card', () => {
    updateToast({ status: 'degraded', card, storedScreenshot: 'full-page' })
    expect(shadow().querySelector('.facts')!.textContent).toBe(
      'Full page screenshot · MHTML · sha256 recorded · #42'
    )
  })

  it('keeps the requested-mode facts line on a success card from a scrolling request', () => {
    // The real outcome carries the stored kind on success too; the
    // requested-mode line must win over it.
    updateToast({ status: 'success', card, scrolling: true, storedScreenshot: 'full-page' })
    expect(shadow().querySelector('.check')).not.toBeNull()
    expect(shadow().querySelector('.warn')).toBeNull()
    expect(shadow().querySelector('.facts')!.textContent).toBe(
      'Full page (scrolling) · MHTML · sha256 recorded · #42'
    )
  })

  it.each(['view', 'recapture'])(
    'dispatches %s and dismisses when acknowledged',
    async (action) => {
      updateToast({ status: 'success', card, scrolling: true })
      click(`.${action}`)
      await settle()
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'CAPTURE_CARD_ACTION', action })
      )
      expect(document.getElementById('birdbrain-capture-toast')).toBeNull()
    }
  )

  it('stays up and shows the refusal when Capture again is refused', async () => {
    const refusal = 'Not captured: a capture, Tag or Quote in this tab is already running.'
    updateToast({ status: 'success', card, scrolling: true })
    send.mockResolvedValueOnce({ ok: false, error: refusal })
    click('.recapture')
    await settle()
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CAPTURE_CARD_ACTION', action: 'recapture' })
    )
    expect(shadow().querySelector('.card')).not.toBeNull()
    expect(shadow().querySelector('[role=alert]')!.textContent).toBe(refusal)
  })

  it.each(['mouseleave', 'focusout'])(
    'stays up after %s until every reply is in, then holds five seconds',
    async (left) => {
      const replies: Array<(reply: unknown) => void> = []
      send.mockImplementation(() => new Promise((resolve) => replies.push(resolve)))
      updateToast({ status: 'success', card })
      click('.tag')
      click('.recapture')
      shadow().querySelector('.card')!.dispatchEvent(new Event(left))
      vi.advanceTimersByTime(9000)
      replies[0]({ ok: true })
      await settle()
      vi.advanceTimersByTime(9000)
      expect(document.getElementById('birdbrain-capture-toast')).not.toBeNull()

      replies[1]({ ok: false, error: 'Not captured — Birdbrain did not answer' })
      await settle()
      vi.advanceTimersByTime(4999)
      expect(shadow().querySelector('[role=alert]')!.textContent).toBe(
        'Not captured — Birdbrain did not answer'
      )
      expect(shadow().querySelector('.card')!.classList).toContain('visible')
      vi.advanceTimersByTime(201)
      expect(document.getElementById('birdbrain-capture-toast')).toBeNull()
    }
  )

  it('labels the button that captures the page in the tab "Capture again"', () => {
    updateToast({ status: 'success', card })
    expect(shadow().querySelector('.recapture')!.textContent).toBe('Capture again')
    expect(shadow().querySelector('.card')!.textContent).not.toContain('Recapture')
  })

  it('names the extension when its worker sends no answer', async () => {
    updateToast({ status: 'success', card })
    send.mockResolvedValueOnce(undefined)
    click('.view')
    await settle()
    expect(shadow().querySelector('[role=alert]')!.textContent).toBe(
      'The extension did not answer. Try again.'
    )
  })

  it('holds five seconds, pauses for interaction, and can be dismissed immediately', () => {
    updateToast({ status: 'success', card })
    vi.advanceTimersByTime(4000)
    expect(document.getElementById('birdbrain-capture-toast')).not.toBeNull()
    shadow().querySelector('.card')!.dispatchEvent(new Event('mouseenter'))
    vi.advanceTimersByTime(6000)
    expect(document.getElementById('birdbrain-capture-toast')).not.toBeNull()
    shadow().querySelector('.card')!.dispatchEvent(new Event('mouseleave'))
    vi.advanceTimersByTime(5200)
    expect(document.getElementById('birdbrain-capture-toast')).toBeNull()
    updateToast({ status: 'success', card })
    click('.dismiss')
    expect(document.getElementById('birdbrain-capture-toast')).toBeNull()
  })

  it('restores the exact original DOM synchronously before recapture and refuses a late card during frames', () => {
    const expected = document.documentElement.outerHTML
    updateToast({ status: 'success', card })
    expect(document.documentElement.outerHTML).not.toBe(expected)
    expect(suppressCaptureUi()).toEqual([])
    expect(document.documentElement.outerHTML).toBe(expected)
    updateToast({ status: 'success', card })
    vi.runAllTimers()
    expect(document.documentElement.outerHTML).toBe(expected)
    releaseCaptureUiSuppression()
    updateToast({ status: 'success', card })
    expect(shadow().querySelector('.card')).not.toBeNull()
  })

  it('leaves nothing of a cut-short card in the page once frames may be taken', () => {
    const expected = document.documentElement.outerHTML
    const partial = {
      status: 'degraded',
      card,
      message: 'Captured (partial screenshot)',
      storedScreenshot: 'partial'
    } as const
    updateToast(partial)
    expect(document.documentElement.outerHTML).not.toBe(expected)
    expect(suppressCaptureUi()).toEqual([])
    expect(document.documentElement.outerHTML).toBe(expected)
    updateToast(partial)
    vi.runAllTimers()
    expect(document.documentElement.outerHTML).toBe(expected)
  })
})

// #2263: the refusal notice ('skipped') dismisses at 2000 ms and its host is removed 200 ms later.
// A result drawn into that host during the fade must outlive the fade's removal deadline, and one
// drawn during the 2000 ms hold must outlive the notice's own dismissal.
describe('a result arriving while an earlier notice fades', () => {
  const host = () => document.getElementById('birdbrain-capture-toast')
  const refusal = 'Not captured: a capture, Tag or Quote in this tab is already running.'
  const results = [
    {
      name: 'success card',
      show: () => updateToast({ status: 'success', card }),
      visible: () => shadow().querySelector('.card') !== null
    },
    {
      name: 'error message',
      show: () => updateToast({ status: 'error', message: 'Capture failed: upload refused' }),
      visible: () =>
        shadow().querySelector('.message')?.textContent === 'Capture failed: upload refused'
    }
  ]

  const cases = [
    ...results.flatMap((result) => [2100, 2300].map((at) => ({ ...result, at }))),
    { ...results[1], at: 1000 }
  ]

  it.each(cases)(
    'keeps a $name drawn $at ms after the notice, then dismisses it on its own schedule',
    ({ show, visible, at }) => {
      updateToast({ status: 'skipped', message: refusal })
      vi.advanceTimersByTime(at)
      show()
      vi.advanceTimersByTime(200)
      expect(host()).not.toBeNull()
      expect(visible()).toBe(true)
      // Both results hold for 5000 ms from when they were drawn, then fade for 200 ms.
      vi.advanceTimersByTime(4799)
      expect(visible()).toBe(true)
      vi.advanceTimersByTime(200)
      expect(host()).not.toBeNull()
      vi.advanceTimersByTime(1)
      expect(host()).toBeNull()
    }
  )

  it('keeps the selector progress notice drawn while the notice fades', () => {
    updateToast({ status: 'skipped', message: refusal })
    vi.advanceTimersByTime(2100)
    // The UPDATE_CAPTURE_TOAST the background sends while a selector is created.
    updateToast({ status: 'capturing', message: 'Creating selector...' })
    vi.advanceTimersByTime(200)
    expect(host()).not.toBeNull()
    expect(shadow().querySelector('.message')?.textContent).toBe('Creating selector...')
  })

  it('keeps one fade pending when removal is asked for twice', () => {
    updateToast({ status: 'skipped', message: refusal })
    removeToast()
    vi.advanceTimersByTime(100)
    removeToast()
    updateToast({ status: 'success', card })
    vi.advanceTimersByTime(300)
    expect(shadow().querySelector('.card')).not.toBeNull()
  })

  it('strips the fading notice synchronously on suppression and leaves no pending removal', () => {
    const expected = document.documentElement.outerHTML
    updateToast({ status: 'skipped', message: refusal })
    vi.advanceTimersByTime(2100)
    expect(host()).not.toBeNull()
    expect(suppressCaptureUi()).toEqual([])
    expect(document.documentElement.outerHTML).toBe(expected)
    expect(vi.getTimerCount()).toBe(0)
    vi.runAllTimers()
    expect(document.documentElement.outerHTML).toBe(expected)
    releaseCaptureUiSuppression()
    updateToast({ status: 'success', card })
    vi.advanceTimersByTime(200)
    expect(shadow().querySelector('.card')).not.toBeNull()
  })

  it('cancels the notice dismissal on suppression during its hold', () => {
    updateToast({ status: 'skipped', message: refusal })
    vi.advanceTimersByTime(1000)
    suppressCaptureUi()
    expect(host()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    releaseCaptureUiSuppression()
    // showToast cancels no timer, so a dismissal left armed would fade this notice out at 2000 ms.
    showToast({ status: 'capturing' })
    vi.advanceTimersByTime(1500)
    expect(shadow().querySelector('.message')?.textContent).toBe('Capturing page...')
  })
})
